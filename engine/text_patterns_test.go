package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func textPatternInput(n int) []Input {
	input := Input{Collection: "Logs", IDField: "id", Records: make([]Record, n)}
	for i := range input.Records {
		raw := fmt.Sprintf(`"https:\/\/eu-public.ingest.example.net\/v3\/events\/host-%03d/event-%06d/مُراجعة-\u2603-'audit?sig=\"ok\""`, i%29, i)
		switch {
		case i%17 == 0: // Both ends can differ and order is not regular.
			raw = fmt.Sprintf(`"noise %d !\t🙂"`, i*i)
		case i%61 == 0:
			raw = "null"
		}
		row := Record{"id": json.RawMessage(fmt.Sprint(i)), "url": json.RawMessage(raw)}
		if i%83 == 0 {
			delete(row, "url")
		}
		input.Records[i] = row
	}
	return []Input{input}
}

func TestVDONTextTemplateRoundTrip(t *testing.T) {
	all := textPatternInput(seriesMax*2 + 8)
	raw, e := json.Marshal(all)
	if e != nil {
		t.Fatal(e)
	}
	var series, baseline, written bytes.Buffer
	if e := run([]string{"encode-catalog-patterns"}, bytes.NewReader(raw), &series); e != nil {
		t.Fatal(e)
	}
	if e := run([]string{"encode-catalog-positional"}, bytes.NewReader(raw), &baseline); e != nil {
		t.Fatal(e)
	}
	if !strings.Contains(series.String(), "@text(") || !strings.Contains(series.String(), "&'") || series.Len()*2 >= baseline.Len() {
		t.Fatalf("template not profitable: %d to %d", baseline.Len(), series.Len())
	}
	for i := 0; i < 3; i++ {
		var again bytes.Buffer
		if e := run([]string{"encode-catalog-patterns"}, bytes.NewReader(raw), &again); e != nil || !bytes.Equal(again.Bytes(), series.Bytes()) {
			t.Fatalf("nondeterministic run: %v", e)
		}
	}
	got, e := readCatalog(bytes.NewReader(series.Bytes()))
	if e != nil || !sameSeriesCatalog(all, got) {
		t.Fatalf("not exact: %v", e)
	}
	if e := run([]string{"decode-catalog"}, bytes.NewReader(series.Bytes()), &written); e != nil {
		t.Fatal(e)
	}
	if e := json.Unmarshal(written.Bytes(), &got); e != nil || !sameSeriesCatalog(all, got) {
		t.Fatalf("CLI text mismatch: %v", e)
	}
	t.Logf("mixed URLs: %d -> %d bytes", baseline.Len(), series.Len())
}

func TestVDONTextTemplateIDAndEscapes(t *testing.T) {
	all := []Input{{Collection: "Identifiers", IDField: "id"}}
	for i := 0; i < 50; i++ {
		raw := fmt.Sprintf(`"أ ب /\u0022/\t/\u00%s/\\end quote' 😀"`, []string{"e9", "f6", "e0"}[i%3])
		raw = raw[:len(raw)-1] + fmt.Sprint(i) + `"`
		all[0].Records = append(all[0].Records, Record{"id": json.RawMessage(raw)})
	}
	var series bytes.Buffer
	if e := writePositionalPatterns(&series, all); e != nil || !strings.Contains(series.String(), "@text(") {
		t.Fatalf("expected profitable exact string IDs: %v", e)
	}
	got, e := readCatalog(bytes.NewReader(series.Bytes()))
	if e != nil || !sameSeriesCatalog(all, got) {
		t.Fatalf("ID/escape mismatch: %v", e)
	}
}

func TestVDONTextTemplateRejectsBadScope(t *testing.T) {
	base := "X(id):\n  @columns(id)\n"
	block := "  @text(8,0,'prefix-','')\n"
	for _, text := range []string{
		"  (&'abc')\n",
		"  @text(8,1,'abc','')\n",
		"  @text(1,0,'abc','')\n",
		"  @text(8,0,'','')\n",
		"  @text(1025,0,'abc','')\n",
		"  @text(8,0,'\\u0','')\n",
		block + "  @text(8,0,'xyz','')\n",
		block + "  @series(8,(0,1,0))\n",
		block + "  (&123)\n",
		block + "  (&'1')\n",
		block + "  (&'1')\nY(id):\n",
		block + strings.Repeat("  (&'same')\n", 8),
		block + strings.Repeat("  ('literal')\n", 1) + "  (&'literal')\n",
	} {
		if _, e := readCatalog(strings.NewReader(base + text)); e == nil {
			t.Errorf("accepted invalid scope: %q", text)
		}
	}
}

func TestVDONTextTemplateFallsBackOnNoise(t *testing.T) {
	all := textPatternInput(2048)
	for i, row := range all[0].Records {
		n := uint32(i)*0x7feb352d + 0x846ca68b
		row["url"] = json.RawMessage(fmt.Sprintf(`"%08x%08x"`, n, n*0x846ca68b))
	}
	var p, s bytes.Buffer
	if e := writePositional(&p, all, false); e != nil {
		t.Fatal(e)
	}
	if e := writePositionalPatterns(&s, all); e != nil || !bytes.Equal(s.Bytes(), p.Bytes()) {
		t.Fatalf("noise fallback changed: %v (%d vs %d)", e, p.Len(), s.Len())
	}
}

func BenchmarkVDONTextTemplate(b *testing.B) {
	for _, series := range []bool{false, true} {
		b.Run(fmt.Sprintf("series_%t", series), func(b *testing.B) {
			all := textPatternInput(100_000)
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				var dst bytes.Buffer
				if e := writePositionalMode(&dst, all, series, series); e != nil {
					b.Fatal(e)
				}
				b.ReportMetric(float64(dst.Len()), "encoded_B")
			}
		})
	}
}

func BenchmarkVDONTextTemplateDecode(b *testing.B) {
	for _, series := range []bool{false, true} {
		b.Run(fmt.Sprintf("patterns_%t", series), func(b *testing.B) {
			all := textPatternInput(100_000)
			var dst bytes.Buffer
			if e := writePositionalMode(&dst, all, series, series); e != nil {
				b.Fatal(e)
			}
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				got, e := readCatalog(bytes.NewReader(dst.Bytes()))
				if e != nil || len(got) != 1 || len(got[0].Records) != len(all[0].Records) {
					b.Fatalf("decode: %v", e)
				}
			}
		})
	}
}
