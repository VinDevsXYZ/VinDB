import AppKit
@main
struct HighlightTests {
    static func main() {
        let s = "# VDON 2\n^2 = {'name': '📦 True # ^3 75 select and', 'active': False}\nAssets(id):\n  -\n    price: -42.25\n    item: ^2_delta({'size': 100})\nrun:\n  select Assets where price >= 7 and price < 9\n  print Assets where name == 'can\\'t #stop'\n"
        let storage = NSTextStorage(string: s)
        let text = s as NSString
        let font = NSFont.monospacedSystemFont(ofSize: 15, weight: .regular)
        storage.addAttribute(.font, value: font, range: NSRange(location: 0, length: storage.length))
        VDONHighlight.apply(to: storage)
        func c(_ term: String) -> NSColor {
            let i = text.range(of: term).location
            precondition(i != NSNotFound)
            return storage.attribute(.foregroundColor, at: i, effectiveRange: nil) as! NSColor
        }
        precondition(storage.string == s)
        precondition(c("# VDON") == VDONHighlight.muted)
        precondition(c("True") == c("📦") && c("# ^3") == c("📦") && c("^3") == c("📦") && c("75") == c("📦"))
        precondition(c("#stop") == c("📦") && c("False") != c("📦"))
        precondition(c("select Assets") != c("📦"))
        precondition(c("and price") == c("select Assets") && c("and'") == c("📦"))
        precondition(c(">=") == c("< 9") && c(">=") != c("7 and"))
        precondition(c("^2_delta") == VDONHighlight.accent && c("-\n") == VDONHighlight.accent)
        precondition(c("-42") == c("100") && c("Assets(id)") != c("item:"))
        precondition(storage.attribute(.font, at: 0, effectiveRange: nil) as? NSFont == font)
        print("VDON lexical coloring passed, including protected strings, comments and Unicode.")
    }
}
