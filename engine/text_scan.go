package main

import (
	"bytes"
	"encoding/json"
	"strings"
	"unicode/utf8"
)

type textSpan struct{ keyStart, keyEnd, start, end int }

func scanNotation(raw []byte) (string, bool) {
	if !utf8.Valid(raw) || !json.Valid(raw) {
		return "", false
	}
	var out strings.Builder
	out.Grow(len(raw) + 16)
	if !scanNotationValue(&out, raw, skipValueSpace(raw, 0), 0) {
		return "", false
	}
	return out.String(), true
}

func appendLiteralText(out *strings.Builder, raw []byte) {
	out.WriteByte('\'')
	start := 0
	for i := 0; i < len(raw); i++ {
		if raw[i] == '\\' {
			i++
			continue
		}
		if raw[i] == '\'' {
			out.Write(raw[start:i])
			out.WriteString("\\'")
			start = i + 1
		}
	}
	out.Write(raw[start:])
	out.WriteByte('\'')
}
func scanNotationValue(out *strings.Builder, raw []byte, at, depth int) bool {
	if depth > 32 {
		return false
	}
	switch raw[at] {
	case '{':
		// Compact native spans in a small stack buffer. Wider or escaped-key
		// objects retain the general JSON path and its duplicate-key semantics.
		var fields [16]textSpan
		n := 0
		i := skipValueSpace(raw, at+1)
		for raw[i] != '}' {
			if n == len(fields) {
				return false
			}
			start, end := i, nativeEnd(raw, i)
			if bytes.IndexByte(raw[start+1:end-1], '\\') >= 0 {
				return false
			}
			i = skipValueSpace(raw, skipValueSpace(raw, end)+1)
			vEnd := nativeEnd(raw, i)
			f := textSpan{start + 1, end - 1, i, vEnd}
			j := n
			for j > 0 {
				prev := fields[j-1]
				order := bytes.Compare(raw[prev.keyStart:prev.keyEnd], raw[f.keyStart:f.keyEnd])
				if order == 0 {
					return false
				}
				if order < 0 {
					break
				}
				fields[j] = prev
				j--
			}
			fields[j] = f
			n++
			i = skipValueSpace(raw, vEnd)
			if raw[i] == ',' {
				i = skipValueSpace(raw, i+1)
			}
		}
		out.WriteByte('{')
		for i, f := range fields[:n] {
			if i > 0 {
				out.WriteString(", ")
			}
			appendLiteralText(out, raw[f.keyStart:f.keyEnd])
			out.WriteString(": ")
			if !scanNotationValue(out, raw, f.start, depth+1) {
				return false
			}
		}
		out.WriteByte('}')
	case '[':
		out.WriteByte('[')
		i := skipValueSpace(raw, at+1)
		for n := 0; raw[i] != ']'; n++ {
			if n > 0 {
				out.WriteString(", ")
			}
			if !scanNotationValue(out, raw, i, depth+1) {
				return false
			}
			i = skipValueSpace(raw, nativeEnd(raw, i))
			if raw[i] == ',' {
				i = skipValueSpace(raw, i+1)
			}
		}
		out.WriteByte(']')
	case '"':
		appendLiteralText(out, raw[at+1:nativeEnd(raw, at)-1])
	case 't':
		out.WriteString("True")
	case 'f':
		out.WriteString("False")
	case 'n':
		out.WriteString("None")
	default:
		out.Write(raw[at:nativeEnd(raw, at)])
	}
	return true
}
