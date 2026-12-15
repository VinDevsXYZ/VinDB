package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

const maxRow = 16 << 20
const buckets = 256

type Record map[string]json.RawMessage
type Ref struct {
	Offset int64
	Length int
	Hash   string
}
type Index struct {
	Version    int
	Collection string
	IDField    string
	Fields     []string
	Dictionary []string
	Buckets    [buckets]Ref
	OffsetSize int64
	Size       int64
}
type SealedIndex struct {
	Payload json.RawMessage
	Hash    [32]byte
}
type Input struct {
	Collection string
	IDField    string
	Records    []Record
}

var ident = regexp.MustCompile("^[A-Za-z_][A-Za-z0-9_]*$")
var number = regexp.MustCompile("^-?(0|[1-9][0-9]*)([.][0-9]+)?([eE][+-]?[0-9]+)?$")

func digest(b []byte) string {
	sum := sha256.Sum256(b)
	return base64.RawStdEncoding.EncodeToString(sum[:])
}

func bucketFor(id string) byte { return sha256.Sum256([]byte(id))[0] }

func encode(v any) string {
	var out strings.Builder
	appendNotation(&out, v)
	return out.String()
}
func appendNotation(out *strings.Builder, v any) {
	switch x := v.(type) {
	case nil:
		out.WriteString("None")
	case bool:
		if x {
			out.WriteString("True")
		} else {
			out.WriteString("False")
		}
	case string:
		p, _ := json.Marshal(x)
		out.WriteByte('\'')
		for _, c := range p[1 : len(p)-1] {
			if c == '\'' {
				out.WriteByte('\\')
			}
			out.WriteByte(c)
		}
		out.WriteByte('\'')
	case json.Number:
		out.WriteString(x.String())
	case []any:
		out.WriteByte('[')
		for i, e := range x {
			if i > 0 {
				out.WriteString(", ")
			}
			appendNotation(out, e)
		}
		out.WriteByte(']')
	case map[string]any:
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		out.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				out.WriteString(", ")
			}
			appendNotation(out, k)
			out.WriteString(": ")
			appendNotation(out, x[k])
		}
		out.WriteByte('}')
	default:
		panic("non-JSON value")
	}
}

// plainQuotedASCII recognizes only the subset whose bytes are unchanged by
// JSON marshaling and VDON literal conversion. All escapes, Unicode and
// unusual input go through the full parser.
func plainQuotedASCII(p string, quote byte) bool {
	if len(p) < 2 || p[0] != quote || p[len(p)-1] != quote {
		return false
	}
	for i := 1; i < len(p)-1; i++ {
		b := p[i]
		if b < 0x20 || b >= 0x7f || b == '"' || b == '\'' || b == '\\' || b == '<' || b == '>' || b == '&' {
			return false
		}
	}
	return true
}

func notation(p json.RawMessage) (string, error) {
	if len(p) > 0 {
		switch p[0] {
		case '[', '{':
			if v, ok := scanNotation(p); ok {
				return v, nil
			}
		case 't':
			if string(p) == "true" {
				return "True", nil
			}
		case 'f':
			if string(p) == "false" {
				return "False", nil
			}
		case 'n':
			if string(p) == "null" {
				return "None", nil
			}
		default:
			if (p[0] == '-' || (p[0] >= '0' && p[0] <= '9')) && validNumberLiteral(p) {
				return string(p), nil
			}
		}
	}

	if len(p) >= 2 && p[0] == '"' && plainQuotedASCII(string(p), '"') {
		return "'" + string(p[1:len(p)-1]) + "'", nil
	}
	if !utf8.Valid(p) {
		return "", fmt.Errorf("invalid UTF-8")
	}
	var v any
	d := json.NewDecoder(bytes.NewReader(p))
	d.UseNumber()
	if err := d.Decode(&v); err != nil {
		return "", err
	}
	return encode(v), nil
}

func textDelimiter(c byte) bool {
	switch c {
	case ' ', '\t', '\r', '\n', '{', '}', '[', ']', ':', ',':
		return true
	}
	return false
}

// lexical conversion is deliberately non-executable: no Python interpreter or eval.
func decode(s string) (json.RawMessage, error) {
	if plainQuotedASCII(s, '\'') {
		b := make([]byte, len(s))
		b[0], b[len(b)-1] = '"', '"'
		copy(b[1:len(b)-1], s[1:len(s)-1])
		return b, nil
	}
	switch s {
	case "None":
		return json.RawMessage("null"), nil
	case "True":
		return json.RawMessage("true"), nil
	case "False":
		return json.RawMessage("false"), nil
	}
	if len(s) > 0 && (s[0] == '-' || (s[0] >= '0' && s[0] <= '9')) && validNumberLiteral([]byte(s)) {
		return json.RawMessage(s), nil
	}
	var j strings.Builder
	j.Grow(len(s))
	for i := 0; i < len(s); {
		c := s[i]
		if c == '\'' {
			j.WriteByte('"')
			i++
			closed := false
			for i < len(s) {
				c = s[i]
				i++
				if c == '\'' {
					closed = true
					break
				}
				if c == '\\' {
					if i >= len(s) {
						break
					}
					if s[i] != '\'' {
						j.WriteByte('\\')
					}
					j.WriteByte(s[i])
					i++
					continue
				}
				if c == '"' {
					j.WriteByte('\\')
				}
				j.WriteByte(c)
			}
			if !closed {
				return nil, fmt.Errorf("unterminated string")
			}
			j.WriteByte('"')
			continue
		}
		if textDelimiter(c) {
			j.WriteByte(c)
			i++
			continue
		}
		b := i
		for i < len(s) && !textDelimiter(s[i]) && s[i] != '\'' {
			i++
		}
		tok := s[b:i]
		switch tok {
		case "None":
			j.WriteString("null")
		case "True":
			j.WriteString("true")
		case "False":
			j.WriteString("false")
		default:
			if !validNumberLiteral([]byte(tok)) {
				return nil, fmt.Errorf("invalid value token")
			}
			j.WriteString(tok)
		}
	}
	b := []byte(j.String())
	if !json.Valid(b) {
		return nil, fmt.Errorf("invalid VDON expression")
	}
	return b, nil
}
func split(row string) ([]string, error) {
	if len(row) < 2 || row[0] != '(' || row[len(row)-1] != ')' {
		return nil, fmt.Errorf("invalid tuple")
	}
	row = row[1 : len(row)-1]
	a := []string{}
	depth, start := 0, 0
	quoted := false
	for i := 0; i < len(row); i++ {
		c := row[i]
		if quoted {
			if c == '\\' {
				i++
			} else if c == '\'' {
				quoted = false
			}
			continue
		}
		switch c {
		case '\'':
			quoted = true
		case '[', '{', '(':
			depth++
		case ']', '}', ')':
			depth--
		case ',':
			if depth == 0 {
				a = append(a, strings.TrimSpace(row[start:i]))
				start = i + 1
			}
		}
		if depth < 0 {
			return nil, fmt.Errorf("invalid nesting")
		}
	}
	if quoted || depth != 0 {
		return nil, fmt.Errorf("unclosed value")
	}
	a = append(a, strings.TrimSpace(row[start:]))
	return a, nil
}
func recordKey(raw json.RawMessage) (string, error) {
	if len(raw) > 0 && raw[0] == '"' {
		var id string
		if json.Unmarshal(raw, &id) == nil && id != "" {
			return "s:" + id, nil
		}
	} else if id, err := strconv.ParseInt(string(raw), 10, 64); err == nil && id >= -9007199254740991 && id <= 9007199254740991 {
		return "i:" + strconv.FormatInt(id, 10), nil
	}
	return "", fmt.Errorf("expected a non-empty string or safe integer ID")
}
func syncDir(p string) error {
	f, e := os.Open(p)
	if e != nil {
		return e
	}
	defer f.Close()
	return f.Sync()
}
func build(dir string, in Input) error {
	if !ident.MatchString(in.Collection) || in.IDField == "" {
		return fmt.Errorf("invalid collection or ID field")
	}
	fields := map[string]bool{in.IDField: true}
	count := map[string]int{}
	rows := make([]map[string]string, 0, len(in.Records))
	ids := map[string]bool{}
	for _, r := range in.Records {
		id, e := recordKey(r[in.IDField])
		if e != nil {
			return e
		}
		if ids[id] {
			return fmt.Errorf("duplicate record ID")
		}
		ids[id] = true
		a := map[string]string{}
		for k, v := range r {
			fields[k] = true
			t, e := notation(v)
			if e != nil {
				return e
			}
			a[k] = t
			if k != in.IDField && len(t) >= 7 && len(t) <= 1024 {
				count[t]++
			}
		}
		rows = append(rows, a)
	}
	ix := Index{Version: 2, Collection: in.Collection, IDField: in.IDField}
	var rowsByBucket [buckets]map[string]Ref
	for k := range fields {
		ix.Fields = append(ix.Fields, k)
	}
	sort.Strings(ix.Fields)
	dict := makeDictionary(count)
	ix.Dictionary = dict.values
	refs := dict.render
	if e := os.Mkdir(dir, 0700); e != nil {
		return e
	}
	published := false
	defer func() {
		if !published {
			os.RemoveAll(dir)
		}
	}()
	data, e := os.OpenFile(filepath.Join(dir, "data.vdon"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if e != nil {
		return e
	}
	defer data.Close()
	w := bufio.NewWriter(data)
	var off int64
	write := func(s string) error { n, e := w.WriteString(s); off += int64(n); return e }
	if e = write(vdonHeader(ix)); e != nil {
		return e
	}
	for i, a := range rows {
		f := []string{}
		for _, k := range ix.Fields {
			t, ok := a[k]
			if !ok {
				t = "?"
			}
			if k != in.IDField && refs[t] != "" {
				t = refs[t]
			}
			f = append(f, t)
		}
		line := "(" + strings.Join(f, ", ") + ")"
		if len(line) > maxRow {
			return fmt.Errorf("row exceeds limit")
		}
		id, _ := recordKey(in.Records[i][in.IDField])
		bucket := bucketFor(id)
		if rowsByBucket[bucket] == nil {
			rowsByBucket[bucket] = map[string]Ref{}
		}
		rowsByBucket[bucket][id] = Ref{off, len(line), digest([]byte(line))}
		if e = write(line + "\n"); e != nil {
			return e
		}
	}
	ix.Size = off
	if e = w.Flush(); e != nil {
		return e
	}
	if e = data.Sync(); e != nil {
		return e
	}
	if e = data.Close(); e != nil {
		return e
	}
	offsets, e := os.OpenFile(filepath.Join(dir, "offsets"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if e != nil {
		return e
	}
	defer offsets.Close()
	for i, bucket := range rowsByBucket {
		if len(bucket) == 0 {
			continue
		}
		data, e := json.Marshal(bucket)
		if e != nil {
			return e
		}
		if len(data) > maxRow {
			return fmt.Errorf("index partition exceeds limit")
		}
		ix.Buckets[i] = Ref{ix.OffsetSize, len(data), digest(data)}
		if _, e = offsets.Write(data); e != nil {
			return e
		}
		ix.OffsetSize += int64(len(data))
	}
	if e = offsets.Sync(); e != nil {
		return e
	}
	if e = offsets.Close(); e != nil {
		return e
	}
	tmp, e := os.OpenFile(filepath.Join(dir, "index.tmp"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if e != nil {
		return e
	}
	payload, e := json.Marshal(ix)
	if e == nil {
		e = json.NewEncoder(tmp).Encode(SealedIndex{payload, sha256.Sum256(payload)})
	}
	if e == nil {
		e = tmp.Sync()
	}
	ce := tmp.Close()
	if e != nil {
		return e
	}
	if ce != nil {
		return ce
	}
	if e = os.Rename(filepath.Join(dir, "index.tmp"), filepath.Join(dir, "index")); e != nil {
		return e
	}
	if e = syncDir(dir); e != nil {
		return e
	}
	if e = syncDir(filepath.Dir(dir)); e != nil {
		return e
	}
	published = true
	return nil
}

type DB struct {
	data    *os.File
	offsets *os.File
	index   Index
	cached  [buckets]map[string]Ref
}

func openDB(dir string) (*DB, error) {
	f, e := os.Open(filepath.Join(dir, "index"))
	if e != nil {
		return nil, e
	}
	defer f.Close()
	var sealed SealedIndex
	dec := json.NewDecoder(f)
	if e = dec.Decode(&sealed); e != nil {
		return nil, e
	}
	var trailing any
	if e = dec.Decode(&trailing); e != io.EOF {
		return nil, fmt.Errorf("unexpected trailing index data")
	}
	if sha256.Sum256(sealed.Payload) != sealed.Hash {
		return nil, fmt.Errorf("index checksum mismatch")
	}
	var ix Index
	if e = json.Unmarshal(sealed.Payload, &ix); e != nil {
		return nil, e
	}
	if ix.Version != 2 || len(ix.Fields) == 0 || ix.OffsetSize < 0 || ix.Size < 0 {
		return nil, fmt.Errorf("invalid VDON index")
	}
	d, e := os.Open(filepath.Join(dir, "data.vdon"))
	if e != nil {
		return nil, e
	}
	info, e := d.Stat()
	if e != nil || info.Size() != ix.Size || !info.Mode().IsRegular() {
		d.Close()
		return nil, fmt.Errorf("VDON size mismatch")
	}
	offsets, e := os.Open(filepath.Join(dir, "offsets"))
	if e != nil {
		d.Close()
		return nil, e
	}
	info, e = offsets.Stat()
	if e != nil || info.Size() != ix.OffsetSize || !info.Mode().IsRegular() {
		d.Close()
		offsets.Close()
		return nil, fmt.Errorf("offset index size mismatch")
	}
	return &DB{data: d, offsets: offsets, index: ix}, nil
}
func (d *DB) close() { d.data.Close(); d.offsets.Close() }
func (d *DB) bucket(id byte) (map[string]Ref, error) {
	if d.cached[id] != nil {
		return d.cached[id], nil
	}
	r := d.index.Buckets[id]
	if r.Length == 0 {
		return nil, nil
	}
	if r.Length < 0 || r.Length > maxRow || r.Offset < 0 || r.Offset > d.index.OffsetSize-int64(r.Length) {
		return nil, fmt.Errorf("invalid index partition address")
	}
	data := make([]byte, r.Length)
	if _, e := d.offsets.ReadAt(data, r.Offset); e != nil {
		return nil, e
	}
	if digest(data) != r.Hash {
		return nil, fmt.Errorf("offset partition checksum mismatch")
	}
	var m map[string]Ref
	if e := json.Unmarshal(data, &m); e != nil {
		return nil, e
	}
	d.cached[id] = m
	return m, nil
}
func (d *DB) get(id string) (Record, error) {
	m, e := d.bucket(bucketFor(id))
	if e != nil {
		return nil, e
	}
	r, ok := m[id]
	if !ok {
		return nil, nil
	}
	if r.Length <= 0 || r.Length > maxRow || r.Offset < 0 || r.Offset > d.index.Size-int64(r.Length) {
		return nil, fmt.Errorf("invalid row address")
	}
	b := make([]byte, r.Length)
	if _, e := d.data.ReadAt(b, r.Offset); e != nil {
		return nil, e
	}
	if digest(b) != r.Hash {
		return nil, fmt.Errorf("row checksum mismatch")
	}
	a, e := split(string(b))
	if e != nil || len(a) != len(d.index.Fields) {
		return nil, fmt.Errorf("invalid VDON row")
	}
	out := Record{}
	for n, t := range a {
		if t == "?" {
			continue
		}
		v, e := resolveValue(t, func(i int) (string, bool) {
			if i-2 >= len(d.index.Dictionary) {
				return "", false
			}
			return d.index.Dictionary[i-2], true
		})
		if e != nil {
			return nil, e
		}
		out[d.index.Fields[n]] = v
	}
	rid, e := recordKey(out[d.index.IDField])
	if e != nil || rid != id {
		return nil, fmt.Errorf("record ID mismatch")
	}
	return out, nil
}
func run(args []string, in io.Reader, out io.Writer) error {
	if len(args) > 0 && (args[0] == "encode-vdon-stream" || args[0] == "decode-vdon-stream" || args[0] == "import-vdon-stream") {
		return vdonStreamCommand(args, in, out)
	}
	if len(args) == 1 && (args[0] == "encode-catalog-positional" || args[0] == "encode-catalog-series" || args[0] == "encode-catalog-patterns") {
		return textCommand(args[0], in, out)
	}
	if len(args) > 0 && (args[0] == "snapshot-hash" || args[0] == "rewrite" || args[0] == "rollback") {
		return rewriteCommand(args, out)
	}
	if len(args) > 0 && args[0] == "run-vdon" {
		return runVDON(args[1:], in, out)
	}
	if len(args) < 1 || (len(args) < 2 && args[0] != "encode-text" && args[0] != "decode-text" && args[0] != "encode-catalog" && args[0] != "decode-catalog") {
		return fmt.Errorf("usage: vindb build|serve|verify GENERATION")
	}
	switch args[0] {
	case "pack-pattern-jsonl", "pack-pattern-vdon-stream", "get-pattern-packed", "verify-pattern-packed", "export-pattern-jsonl", "serve-pattern-packed":
		return patternPackedCommand(args, in, out)
	case "pack-large-jsonl", "verify-large-packed":
		return largePackedCommand(args, out)
	case "pack", "pack-paged", "pack-json-paged", "pack-indexed", "pack-json-indexed", "compress-paged", "expand-paged", "unpack", "verify-packed":
		return packedCommand(args, out)
	case "protect", "protect-journal", "protect-compact", "protect-journal-compact", "recover", "check-protected":
		return protectionCommand(args, out)
	}
	if strings.HasPrefix(args[0], "journal-catalog-") {
		return catalogJournalCommand(args, in, out)
	}
	if strings.HasPrefix(args[0], "journal-") {
		return journalCommand(args, in, out)
	}
	if args[0] == "encode-text" || args[0] == "decode-text" || args[0] == "encode-catalog" || args[0] == "decode-catalog" {
		return textCommand(args[0], in, out)
	}
	if args[0] == "build" {
		var x Input
		d := json.NewDecoder(in)
		if e := d.Decode(&x); e != nil {
			return e
		}
		var trailing any
		if e := d.Decode(&trailing); e != io.EOF {
			return fmt.Errorf("expected exactly one input")
		}
		return build(args[1], x)
	}
	d, e := openDB(args[1])
	if e != nil {
		return e
	}
	defer d.close()
	if args[0] == "profile-reads" {
		return d.profileReads(in, out)
	}
	if args[0] == "export" || args[0] == "verify" {
		rows, e := d.walkSnapshot(args[0] == "export")
		if e != nil || args[0] == "verify" {
			return e
		}
		return json.NewEncoder(out).Encode(Input{Collection: d.index.Collection, IDField: d.index.IDField, Records: rows})
	}
	if args[0] != "serve" {
		return fmt.Errorf("unknown command")
	}
	enc := json.NewEncoder(out)
	if e := enc.Encode(map[string]any{"ready": true}); e != nil {
		return e
	}
	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, 4096), maxRow)
	for scanner.Scan() {
		resp := d.scanRead(bytes.TrimSpace(scanner.Bytes()))
		if e = enc.Encode(resp); e != nil {
			return e
		}
	}
	return scanner.Err()
}
func main() {
	if e := run(os.Args[1:], os.Stdin, os.Stdout); e != nil {
		fmt.Fprintln(os.Stderr, e)
		os.Exit(1)
	}
}
