import AppKit

/// A single lexer pass: text inside strings and comments is never recolored.
/// Colors affect foreground only; editor fonts and paragraph settings survive.
enum VDONHighlight {
    private static func rgb(_ hex: Int) -> NSColor {
        NSColor(srgbRed: CGFloat((hex >> 16) & 255) / 255,
                green: CGFloat((hex >> 8) & 255) / 255,
                blue: CGFloat(hex & 255) / 255, alpha: 1)
    }

    static let background = rgb(0x101115)
    static let foreground = rgb(0xf1f1f5)
    static let muted = rgb(0xa2a5b4)
    static let accent = rgb(0xb6a5ff)

    // Alternations consume full tokens. Match incomplete quoted text to EOL for
    // stable editing; escaped quotes and comment markers remain within text.
    private static let token = try! NSRegularExpression(pattern: #"""
    (?mx)
       (\x23[^\r\n]*)
     | ('(?:\\[^\r\n]|[^'\\\r\n])*'?)
     | ("(?:\\[^\r\n]|[^"\\\r\n])*"?)
     | (\^[0-9]+(?:_delta)?)
     | (^ [A-Za-z_][A-Za-z_0-9]* (?=\())
     | (\brun\b (?=[\t\x20]*:))
     | (\b[A-Za-z_][A-Za-z_0-9]* (?=[\t\x20]*:))
     | (\b(?:True|False|None|true|false|null)\b)
     | (\b(?:select|where|print|show|count|limit|from|get|let|find|as|and|or|not|in|order|by|asc|desc|assert|describe|first|last|sum|avg|min|max|list)\b)
     | ((?<![A-Za-z_0-9]) -? (?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)? \b)
     | (^ [\t\x20]* - (?=[\t\x20]*(?:\r?$)))
     | (==|!=|>=|<=|[=:,{}\[\]()<>\!])
    """#)
    private static let colors: [NSColor] = [
        foreground, muted, rgb(0x87dfbc), rgb(0x87dfbc), accent,
        rgb(0xe0ceff), rgb(0xe2aaff), rgb(0x95caff), rgb(0xf8b485),
        rgb(0xde9df9), rgb(0xf8ce79), accent, rgb(0xb0b5c8)
    ]

    static func apply(to storage: NSTextStorage) {
        let range = NSRange(location: 0, length: storage.length)
        if range.length == 0 { return }
        let text = storage.string
        storage.beginEditing()
        defer { storage.endEditing() }
        storage.addAttribute(.foregroundColor, value: foreground, range: range)
        token.enumerateMatches(in: text, range: range) { match, _, _ in
            guard let match else { return }
            for i in 1..<match.numberOfRanges where match.range(at: i).location != NSNotFound {
                storage.addAttribute(.foregroundColor, value: colors[i], range: match.range)
                break
            }
        }
    }
}
