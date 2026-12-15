package main

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"unicode/utf8"
)

const textMarker = "  @text"
const textAffixLimit = 128
const textSampleMax = 12
const textProbeColumns = 16
const textProbeCellBytes = 4096

type textAffix struct {
	prefix, suffix string // JSON string interiors, not decoded strings.
}

type textTemplate struct {
	column, rows int
	textAffix
}

func quoteTextBody(s string) json.RawMessage {
	p := make([]byte, 0, len(s)+2)
	p = append(p, '"')
	p = append(p, s...)
	return append(p, '"')
}

func textBody(raw json.RawMessage) (string, bool) {
	if len(raw) < 2 || len(raw) > textProbeCellBytes || raw[0] != '"' || raw[len(raw)-1] != '"' {
		return "", false
	}
	return string(raw[1 : len(raw)-1]), true
}

func validTextAffix(s string) bool {
	if !utf8.ValidString(s) {
		return false
	}
	var scratch [256]byte
	raw := append(scratch[:0], '"')
	raw = append(raw, s...)
	raw = append(raw, '"')
	return json.Valid(raw)
}

func prefixText(a, b string) string {
	n := min(len(a), len(b), textAffixLimit)
	i := 0
	for i < n && a[i] == b[i] {
		i++
	}
	for i > 0 && !validTextAffix(a[:i]) {
		i--
	}
	return a[:i]
}

func suffixText(a, b string, keep int) string {
	n := min(len(a)-keep, len(b)-keep, textAffixLimit)
	i := 0
	for i < n && a[len(a)-i-1] == b[len(b)-i-1] {
		i++
	}
	for i > 0 && !validTextAffix(a[len(a)-i:]) {
		i--
	}
	return a[len(a)-i:]
}

func (p textAffix) weight() int {
	// Single quotes need a backslash in positional source. The ampersand
	// costs one byte. Everything else is byte-identical in the literal.
	return len(p.prefix) + len(p.suffix) + strings.Count(p.prefix, "'") + strings.Count(p.suffix, "'") - 1
}

func (p textAffix) middle(body string) (string, bool) {
	if len(body) < len(p.prefix)+len(p.suffix) ||
		!strings.HasPrefix(body, p.prefix) || !strings.HasSuffix(body, p.suffix) {
		return "", false
	}
	return body[len(p.prefix) : len(body)-len(p.suffix)], true
}

func (p textTemplate) directive() []byte {
	dst := append([]byte(textMarker), '(')
	dst = strconv.AppendInt(dst, int64(p.rows), 10)
	dst = append(dst, ',')
	dst = strconv.AppendInt(dst, int64(p.column), 10)
	dst = append(dst, ',')
	dst, _ = appendPositionalValue(dst, quoteTextBody(p.prefix))
	dst = append(dst, ',')
	dst, _ = appendPositionalValue(dst, quoteTextBody(p.suffix))
	return append(dst, ')', '\n')
}

// Sampled pairs propose common affixes even when the first/last or any
// intervening rows are outliers. Deterministic search touches at most 12
// sample rows and 16 columns, then verifies one candidate per column.
func detectTextTemplate(rows []Record, keys []string, notes map[string]string) (textTemplate, bool) {
	if len(rows) < seriesMin {
		return textTemplate{}, false
	}
	var best textTemplate
	bestGain := 0
	for col, key := range keys[:min(len(keys), textProbeColumns)] {
		var sample [textSampleMax]string
		n := 0
		size := min(len(rows), textSampleMax)
		for i := 0; i < size; i++ {
			raw := rows[i*(len(rows)-1)/(size-1)][key]
			if col != 0 && notes[string(raw)] != "" {
				continue
			}
			if body, ok := textBody(raw); ok && len(body) >= 4 {
				sample[n] = body
				n++
			}
		}
		if n < 2 {
			continue
		}
		var candidate textAffix
		rank := 0
		seen := make(map[textAffix]bool)
		for i := 0; i < n; i++ {
			for j := i + 1; j < n; j++ {
				// Equality is handled by the existing dictionary.
				if sample[i] == sample[j] {
					continue
				}
				prefix := prefixText(sample[i], sample[j])
				suffix := suffixText(sample[i], sample[j], 0)
				for _, c := range [...]textAffix{
					{prefix: prefix}, {suffix: suffix},
					{prefix: prefix, suffix: suffixText(sample[i], sample[j], len(prefix))},
				} {
					weight := c.weight()
					if weight < 3 || seen[c] {
						continue
					}
					seen[c] = true
					matches := 0
					for _, body := range sample[:n] {
						if middle, ok := c.middle(body); ok && validTextAffix(middle) {
							matches++
						}
					}
					if score := matches * weight; score > rank && matches >= 2 {
						candidate, rank = c, score
					}
				}
			}
		}
		if rank == 0 {
			continue
		}
		t := textTemplate{column: col, rows: len(rows), textAffix: candidate}
		gain := -len(t.directive())
		for _, row := range rows {
			raw := row[key]
			if col != 0 && notes[string(raw)] != "" {
				continue
			}
			if _, ok := t.encodedCell(raw); ok {
				gain += candidate.weight()
			}
		}
		if gain > bestGain {
			best, bestGain = t, gain
		}
	}
	return best, bestGain > 0
}

func (p textTemplate) encodedCell(raw json.RawMessage) (string, bool) {
	body, ok := textBody(raw)
	if !ok {
		return "", false
	}
	mid, ok := p.middle(body)
	return mid, ok && validTextAffix(mid)
}

func parseTextTemplate(line string, width int) (textTemplate, error) {
	err := fmt.Errorf("invalid text template")
	// Escaping may double each affix's source representation.
	if len(line) > 2*2*textAffixLimit+34 {
		return textTemplate{}, err
	}
	var scratch [4]string
	parts, e := splitPositional(line[len(textMarker):], scratch[:0], len(scratch))
	if e != nil || len(parts) != len(scratch) {
		return textTemplate{}, err
	}
	rows, e1 := strconv.Atoi(parts[0])
	col, e2 := strconv.Atoi(parts[1])
	if e1 != nil || e2 != nil || rows < seriesMin || rows > seriesMax || col < 0 || col >= width {
		return textTemplate{}, err
	}
	pre, e1 := decodeTextFragment(parts[2])
	post, e2 := decodeTextFragment(parts[3])
	if e1 != nil || e2 != nil || len(pre) > textAffixLimit || len(post) > textAffixLimit || len(pre)+len(post) == 0 {
		return textTemplate{}, err
	}
	return textTemplate{column: col, rows: rows, textAffix: textAffix{pre, post}}, nil
}

func decodeTextFragment(s string) (string, error) {
	if len(s) < 2 || s[0] != '\'' || s[len(s)-1] != '\'' {
		return "", fmt.Errorf("expected quoted text fragment")
	}
	raw, e := decodePosition(s, nil)
	if e != nil {
		return "", e
	}
	body, ok := textBody(raw)
	if !ok || !utf8.ValidString(body) {
		return "", fmt.Errorf("invalid text fragment")
	}
	return body, nil
}

func (p textTemplate) decodeCell(s string) (json.RawMessage, error) {
	mid, e := decodeTextFragment(s)
	if e != nil {
		return nil, e
	}
	if len(mid)+len(p.prefix)+len(p.suffix)+2 >= maxRow {
		return nil, fmt.Errorf("expanded text cell exceeds line limit")
	}
	raw := make([]byte, 0, len(p.prefix)+len(mid)+len(p.suffix)+2)
	raw = append(raw, '"')
	raw = append(raw, p.prefix...)
	raw = append(raw, mid...)
	raw = append(raw, p.suffix...)
	return append(raw, '"'), nil
}
