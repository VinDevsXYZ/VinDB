package main

// J2 frames store native typed VDON values. JSON remains the client and
// legacy J1 boundary; it is not the representation persisted by J2.
import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

const nativeJournalMagic = "VINDBJ2\n"
const valueDepth = 96
const (
	nvNull byte = iota
	nvFalse
	nvTrue
	nvInt
	nvNumber
	nvText
	nvEscapedText
	nvArray
	nvObject
	nvEnd
)

func nativeU(dst []byte, n uint64) []byte      { return binary.AppendUvarint(dst, n) }
func nativeString(dst []byte, s string) []byte { return append(nativeU(dst, uint64(len(s))), s...) }
func nativeValue(dst []byte, p json.RawMessage) ([]byte, error) {
	if !utf8.Valid(p) || !json.Valid(p) {
		return nil, fmt.Errorf("invalid native value input")
	}
	at := skipValueSpace(p, 0)
	return nativeLex(dst, p, &at, 0)
}

// Input has passed json.Valid. Recursively consume it exactly once without
// constructing a generic object tree or converting numbers to floating point.
func nativeLex(dst []byte, p []byte, at *int, depth int) ([]byte, error) {
	if depth > valueDepth {
		return nil, fmt.Errorf("native value nesting limit")
	}
	i := skipValueSpace(p, *at)
	*at = i
	switch kind := p[i]; kind {
	case '[':
		dst = append(dst, nvArray)
		*at = skipValueSpace(p, i+1)
		for p[*at] != ']' {
			var e error
			dst, e = nativeLex(dst, p, at, depth+1)
			if e != nil {
				return nil, e
			}
			*at = skipValueSpace(p, *at)
			if p[*at] == ',' {
				*at = skipValueSpace(p, *at+1)
			}
		}
		*at += 1
		return append(dst, nvEnd), nil
	case '{':
		dst = append(dst, nvObject)
		*at = skipValueSpace(p, i+1)
		for p[*at] != '}' {
			var e error
			dst, e = nativeLex(dst, p, at, depth+1)
			if e != nil {
				return nil, e
			}
			*at = skipValueSpace(p, *at) + 1
			dst, e = nativeLex(dst, p, at, depth+1)
			if e != nil {
				return nil, e
			}
			*at = skipValueSpace(p, *at)
			if p[*at] == ',' {
				*at = skipValueSpace(p, *at+1)
			}
		}
		*at += 1
		return append(dst, nvEnd), nil
	case 'n':
		*at += 4
		return append(dst, nvNull), nil
	case 't':
		*at += 4
		return append(dst, nvTrue), nil
	case 'f':
		*at += 5
		return append(dst, nvFalse), nil
	default:
		end := nativeEnd(p, i)
		*at = end
		token := p[i:end]
		if kind == '"' {
			if bytes.IndexByte(token, '\\') < 0 {
				return nativeString(append(dst, nvText), string(token[1:len(token)-1])), nil
			}
			var s string
			if e := json.Unmarshal(token, &s); e != nil {
				return nil, e
			}
			// Preserve unpaired UTF-16 surrogates losslessly at the interchange boundary.
			if strings.ContainsRune(s, '�') && bytes.Contains(token, []byte(`\u`)) {
				return nativeString(append(dst, nvEscapedText), string(token)), nil
			}
			return nativeString(append(dst, nvText), s), nil
		}
		if len(token) < 22 && !bytes.Equal(token, []byte("-0")) {
			if n, e := strconv.ParseInt(string(token), 10, 64); e == nil {
				return binary.AppendVarint(append(dst, nvInt), n), nil
			}
		}
		return nativeString(append(dst, nvNumber), string(token)), nil
	}
}
func skipValueSpace(p []byte, i int) int {
	for i < len(p) && (p[i] == ' ' || p[i] == '\n' || p[i] == '\t' || p[i] == '\r') {
		i++
	}
	return i
}
func nativeEnd(p []byte, i int) int {
	switch p[i] {
	case '"':
		for j := i + 1; j < len(p); j++ {
			if p[j] == '\\' {
				j++
			} else if p[j] == '"' {
				return j + 1
			}
		}
	case '[', '{':
		depth := 1
		for j := i + 1; j < len(p); j++ {
			switch p[j] {
			case '"':
				j = nativeEnd(p, j) - 1
			case '[', '{':
				depth++
			case ']', '}':
				depth--
				if depth == 0 {
					return j + 1
				}
			}
		}
	default:
		for j := i + 1; j < len(p); j++ {
			switch p[j] {
			case ',', ']', '}', ' ', '\t', '\r', '\n':
				return j
			}
		}
	}
	return len(p)
}

type nativeCursor struct{ p []byte }

func (c *nativeCursor) one() (byte, error) {
	if len(c.p) == 0 {
		return 0, fmt.Errorf("truncated native value")
	}
	b := c.p[0]
	c.p = c.p[1:]
	return b, nil
}
func (c *nativeCursor) uint() (uint64, error) {
	n, k := binary.Uvarint(c.p)
	if k <= 0 {
		return 0, fmt.Errorf("invalid native length")
	}
	c.p = c.p[k:]
	return n, nil
}
func (c *nativeCursor) text() (string, error) {
	n, e := c.uint()
	if e != nil || n > uint64(len(c.p)) {
		return "", fmt.Errorf("truncated native string")
	}
	b := c.p[:int(n)]
	c.p = c.p[int(n):]
	if !utf8.Valid(b) {
		return "", fmt.Errorf("invalid native UTF-8")
	}
	return string(b), nil
}
func (c *nativeCursor) stringKey(dst []byte) ([]byte, error) {
	kind, e := c.one()
	if e != nil || (kind != nvText && kind != nvEscapedText) {
		return nil, fmt.Errorf("invalid native object key")
	}
	return c.valueOf(dst, kind, 0)
}
func (c *nativeCursor) value(dst []byte, depth int) ([]byte, error) {
	if depth > valueDepth {
		return nil, fmt.Errorf("native value nesting limit")
	}
	k, e := c.one()
	if e != nil {
		return nil, e
	}
	return c.valueOf(dst, k, depth)
}
func (c *nativeCursor) valueOf(dst []byte, k byte, depth int) ([]byte, error) {
	switch k {
	case nvNull:
		return append(dst, "null"...), nil
	case nvFalse:
		return append(dst, "false"...), nil
	case nvTrue:
		return append(dst, "true"...), nil
	case nvInt:
		n, used := binary.Varint(c.p)
		if used <= 0 {
			return nil, fmt.Errorf("invalid native integer")
		}
		c.p = c.p[used:]
		return strconv.AppendInt(dst, n, 10), nil
	case nvNumber, nvText, nvEscapedText:
		s, e := c.text()
		if e != nil {
			return nil, e
		}
		if k == nvNumber {
			if !number.MatchString(s) {
				return nil, fmt.Errorf("invalid native number")
			}
			return append(dst, s...), nil
		}
		if k == nvEscapedText {
			if len(s) < 2 || s[0] != '"' || s[len(s)-1] != '"' || !json.Valid([]byte(s)) {
				return nil, fmt.Errorf("invalid escaped native text")
			}
			return append(dst, s...), nil
		}
		if !strings.ContainsAny(s, "\x00\x01\x02\x03\x04\x05\x06\x07\x08\x09\x0a\x0b\x0c\x0d\x0e\x0f\x10\x11\x12\x13\x14\x15\x16\x17\x18\x19\x1a\x1b\x1c\x1d\x1e\x1f\"\\") {
			dst = append(dst, '"')
			dst = append(dst, s...)
			return append(dst, '"'), nil
		}
		b, _ := json.Marshal(s)
		return append(dst, b...), nil
	case nvArray, nvObject:
		open, close := byte('['), byte(']')
		if k == nvObject {
			open, close = '{', '}'
		}
		dst = append(dst, open)
		for i := 0; ; i++ {
			if len(c.p) == 0 {
				return nil, fmt.Errorf("unterminated native collection")
			}
			if c.p[0] == nvEnd {
				c.p = c.p[1:]
				break
			}
			if i != 0 {
				dst = append(dst, ',')
			}
			var e error
			if k == nvObject {
				dst, e = c.stringKey(dst)
				if e != nil {
					return nil, e
				}
				dst = append(dst, ':')
			}
			dst, e = c.value(dst, depth+1)
			if e != nil {
				return nil, e
			}
			if len(dst) > maxRow {
				return nil, fmt.Errorf("decoded native value too large")
			}
		}
		return append(dst, close), nil
	default:
		return nil, fmt.Errorf("unknown native value type")
	}
}
func encodeNativeEvent(e journalEvent) ([]byte, error) {
	p := make([]byte, 0, 96)
	if s := e.Setup; s != nil {
		p = append(p, 0)
		p = nativeString(p, s.Collection)
		p = nativeString(p, s.IDField)
		p = nativeU(p, uint64(len(s.Indexes)))
		for _, f := range s.Indexes {
			p = nativeString(p, f)
		}
		return p, nil
	}
	p = nativeU(append(p, 1), e.Revision)
	p = nativeU(p, uint64(len(e.Changes)))
	for _, chg := range e.Changes {
		if chg.Put == nil {
			p = append(p, 0)
			var err error
			p, err = nativeValue(p, chg.Delete)
			if err != nil {
				return nil, err
			}
			continue
		}
		var err error
		p, err = appendNativePut(p, chg.Put)
		if err != nil {
			return nil, err
		}
	}
	return p, nil
}
func appendNativePut(p []byte, record Record) ([]byte, error) {
	keys := make([]string, 0, len(record))
	for k := range record {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	p = nativeU(append(p, 1), uint64(len(keys)))
	for _, k := range keys {
		p = nativeString(p, k)
		var err error
		p, err = nativeValue(p, record[k])
		if err != nil {
			return nil, err
		}
	}
	return p, nil
}

func decodeNativeEvent(p []byte) (journalEvent, error) {
	out := journalEvent{}
	c := nativeCursor{p}
	k, e := c.one()
	if e != nil {
		return out, e
	}
	switch k {
	case 0:
		out.Setup = &journalSetup{}
		if out.Setup.Collection, e = c.text(); e != nil {
			return out, e
		}
		if out.Setup.IDField, e = c.text(); e != nil {
			return out, e
		}
		n, e := c.uint()
		if e != nil || n > 16 {
			return out, fmt.Errorf("invalid native schema count")
		}
		for i := uint64(0); i < n; i++ {
			f, e := c.text()
			if e != nil {
				return out, e
			}
			out.Setup.Indexes = append(out.Setup.Indexes, f)
		}
	case 1:
		if out.Revision, e = c.uint(); e != nil {
			return out, e
		}
		n, e := c.uint()
		if e != nil || n == 0 || n > 10000 {
			return out, fmt.Errorf("invalid native change count")
		}
		out.Changes = make([]mutation, int(n))
		for i := range out.Changes {
			kind, e := c.one()
			if e != nil {
				return out, e
			}
			switch kind {
			case 0:
				b, e := c.value(nil, 0)
				if e != nil {
					return out, e
				}
				out.Changes[i].Delete = b
			case 1:
				n, e := c.uint()
				if e != nil || n == 0 || n > uint64(len(c.p))/2 {
					return out, fmt.Errorf("invalid native field count")
				}
				r := Record{}
				for j := uint64(0); j < n; j++ {
					key, e := c.text()
					if e != nil {
						return out, e
					}
					if _, ok := r[key]; ok {
						return out, fmt.Errorf("duplicate native field")
					}
					v, e := c.value(nil, 0)
					if e != nil {
						return out, e
					}
					r[key] = v
				}
				out.Changes[i].Put = r
			default:
				return out, fmt.Errorf("invalid native change type")
			}
		}
	default:
		return out, fmt.Errorf("invalid native frame type")
	}
	if len(c.p) != 0 {
		return out, fmt.Errorf("unexpected trailing native bytes")
	}
	return out, nil
}
