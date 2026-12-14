import AppKit
import UniformTypeIdentifiers

let maxSource = 2 * 1024 * 1024
let labelFont = NSFont.systemFont(ofSize: 12, weight: .semibold)
let codeFont = NSFont.monospacedSystemFont(ofSize: 14, weight: .regular)
let errorColor = NSColor(srgbRed: 1, green: 0.51, blue: 0.53, alpha: 1)

struct RunReport {
    let status: Int32
    let output: String
}
func interpret(_ program: String) -> RunReport {
    guard let engine = Bundle.main.url(forAuxiliaryExecutable: "vindb") else {
        return RunReport(status: 1, output: "The bundled VDON interpreter is missing.")
    }
    let bytes = Data(program.utf8)
    guard bytes.count <= maxSource else { return RunReport(status: 1, output: "Choose a source file under 2 MiB.") }
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("vdon-studio-"+UUID().uuidString, isDirectory: true)
    do {
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: dir) }
        let source = dir.appendingPathComponent("source")
        try bytes.write(to: source)
        let input = try FileHandle(forReadingFrom: source)
        defer { try? input.close() }
        let p = Process()
        let pipe = Pipe()
        p.executableURL = engine
        p.arguments = ["run-vdon", "--plain", "-"]
        p.standardInput = input
        p.standardOutput = pipe
        p.standardError = pipe
        try p.run()
        let timeout = DispatchWorkItem { if p.isRunning { p.terminate() } }
        DispatchQueue.global().asyncAfter(deadline: .now()+5, execute: timeout)
        defer { timeout.cancel() }
        var result = Data()
        let reader = pipe.fileHandleForReading
        while let chunk = try reader.read(upToCount: 32768), !chunk.isEmpty {
            if result.count + chunk.count > maxSource {
                p.terminate()
                p.waitUntilExit()
                return RunReport(status: 1, output: "Output limit reached. Select fewer records.")
            }
            result.append(chunk)
        }
        p.waitUntilExit()
        let out = String(decoding: result, as: UTF8.self).trimmingCharacters(in: .newlines)
        if p.terminationReason == .uncaughtSignal { return RunReport(status: 1, output: "Execution exceeded the time limit.") }
        return RunReport(status: p.terminationStatus, output: out.isEmpty ? "(No output)" : out)
    } catch {
        return RunReport(status: 1, output: error.localizedDescription)
    }
}
func starter() -> String {
    if let url = Bundle.main.url(forResource: "Starter", withExtension: "vdon"),
       let program = try? String(contentsOf: url, encoding: .utf8) { return program }
    return "Assets(id):\n  -\n    id: 'canvas'\n    name: 'Studio canvas'\n"
}

final class Studio: NSObject, NSApplicationDelegate, NSWindowDelegate, NSTextViewDelegate {
    private var window: NSWindow!
    private let editor = NSTextView()
    private let output = NSTextView()
    private let status = NSTextField(labelWithString: "Ready")
    private let fileName = NSTextField(labelWithString: "Starter.vdon")
    private let outputStatus = NSTextField(labelWithString: "No run yet")
    private let divider = NSSplitView()
    private var runButton: NSButton!
    private var file: URL?
    private var lastSaved = ""
    private var running = false
    private var pending: [String] = []
    private var recolor: DispatchWorkItem?
    private lazy var starterText = starter()
    private let smoke = CommandLine.arguments.contains("--smoke-ui")
    private let vdon = UTType(filenameExtension: "vdon") ?? .plainText

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.appearance = NSAppearance(named: .darkAqua)
        window = NSWindow(contentRect: NSRect(x: 0,y: 0,width: 1110,height: 700), styleMask: [.titled,.closable,.miniaturizable,.resizable], backing: .buffered, defer: false)
        window.title = "VDON Studio"
        window.minSize = NSSize(width: 760,height: 460)
        window.delegate = self
        window.isReleasedWhenClosed = false
        window.center()
        window.contentView = layout()
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(editor)
        menu()
        setSource(starterText, url: nil)
        NSApp.activate(ignoringOtherApps: true)
        DispatchQueue.main.async { self.divider.setPosition(self.divider.bounds.width * 0.59, ofDividerAt: 0) }
        if let last = pending.last { load(URL(fileURLWithPath: last)) }
        if smoke { run(nil) }
    }

    func application(_ sender: NSApplication, openFiles filenames: [String]) {
        if window == nil { pending += filenames }
        else if let first = filenames.first, discardAllowed() { load(URL(fileURLWithPath: first)) }
        sender.reply(toOpenOrPrint: .success)
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        dirty && !discardAllowed() ? .terminateCancel : .terminateNow
    }
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if !discardAllowed() { return false }
        lastSaved = editor.string
        return true
    }

    private func row(_ views: [NSView], _ spacing: CGFloat = 10) -> NSStackView {
        let r = NSStackView(views: views)
        r.orientation = .horizontal
        r.alignment = .centerY
        r.spacing = spacing
        return r
    }
    private func caption(_ text: String) -> NSTextField {
        let t = NSTextField(labelWithString: text)
        t.font = labelFont
        t.textColor = VDONHighlight.muted
        return t
    }
    private func fill() -> NSView {
        let view = NSView()
        view.setContentHuggingPriority(.defaultLow, for: .horizontal)
        return view
    }
    private func button(_ text: String,_ symbol: String,_ action: Selector) -> NSButton {
        let b = NSButton(title:text,target:self,action:action)
        b.bezelStyle = .rounded
        b.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
        b.imagePosition = .imageLeading
        return b
    }
    private func area(_ view: NSTextView, editing: Bool) -> NSScrollView {
        view.isRichText = false
        view.allowsUndo = editing
        view.isEditable = editing
        view.isSelectable = true
        view.isAutomaticQuoteSubstitutionEnabled = false
        view.isAutomaticDashSubstitutionEnabled = false
        view.isAutomaticTextReplacementEnabled = false
        view.isContinuousSpellCheckingEnabled = false
        view.isGrammarCheckingEnabled = false
        view.font = codeFont
        view.textColor = VDONHighlight.foreground
        view.insertionPointColor = VDONHighlight.accent
        view.textContainerInset = NSSize(width: 13,height: 13)
        view.backgroundColor = VDONHighlight.background
        view.isVerticallyResizable = true
        view.isHorizontallyResizable = true
        view.autoresizingMask = [.width]
        view.textContainer?.widthTracksTextView = false
        view.textContainer?.containerSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        let scroll = NSScrollView()
        scroll.hasVerticalScroller = true
        scroll.hasHorizontalScroller = true
        scroll.documentView = view
        scroll.borderType = .noBorder
        return scroll
    }
    private func panel(title: String, badge: NSTextField, content: NSView) -> NSView {
        let pane = NSView()
        pane.wantsLayer = true
        pane.layer?.backgroundColor = VDONHighlight.background.cgColor
        let bar = row([caption(title), fill(), badge])
        bar.translatesAutoresizingMaskIntoConstraints = false
        content.translatesAutoresizingMaskIntoConstraints = false
        pane.addSubview(bar)
        pane.addSubview(content)
        NSLayoutConstraint.activate([
            bar.leadingAnchor.constraint(equalTo:pane.leadingAnchor,constant:16),
            bar.trailingAnchor.constraint(equalTo:pane.trailingAnchor,constant:-16),
            bar.topAnchor.constraint(equalTo:pane.topAnchor,constant:10),
            bar.heightAnchor.constraint(equalToConstant:22),
            content.topAnchor.constraint(equalTo:bar.bottomAnchor,constant:6),
            content.leadingAnchor.constraint(equalTo:pane.leadingAnchor),
            content.trailingAnchor.constraint(equalTo:pane.trailingAnchor),
            content.bottomAnchor.constraint(equalTo:pane.bottomAnchor),
            pane.widthAnchor.constraint(greaterThanOrEqualToConstant:280)
        ])
        return pane
    }
    private func layout() -> NSView {
        let base = NSView()
        base.wantsLayer = true
        base.layer?.backgroundColor = NSColor(srgbRed:0.09,green:0.093,blue:0.12,alpha:1).cgColor
        let logo = NSImageView(image:NSApp.applicationIconImage)
        logo.imageScaling = .scaleProportionallyUpOrDown
        logo.widthAnchor.constraint(equalToConstant:38).isActive = true
        logo.heightAnchor.constraint(equalToConstant:38).isActive = true
        let title = NSTextField(labelWithString:"VDON Studio")
        title.font = .systemFont(ofSize:20,weight:.bold)
        title.textColor = VDONHighlight.foreground
        runButton = button("Run","play.fill",#selector(run(_:)))
        runButton.bezelColor = VDONHighlight.accent
        let tools = row([logo,title,fill(),button("New","plus",#selector(new(_:))),button("Open","folder",#selector(open(_:))),button("Save","square.and.arrow.down",#selector(save(_:))),runButton],11)
        editor.delegate = self
        output.string = "Run the file to see results here."
        let codeArea = area(editor,editing:true)
        let outputArea = area(output,editing:false)
        outputStatus.font = .monospacedSystemFont(ofSize:11,weight:.regular)
        outputStatus.textColor = VDONHighlight.muted
        fileName.font = .monospacedSystemFont(ofSize:11,weight:.regular)
        fileName.textColor = VDONHighlight.accent
        divider.isVertical = true
        divider.dividerStyle = .thin
        divider.addArrangedSubview(panel(title:"SOURCE",badge:fileName,content:codeArea))
        divider.addArrangedSubview(panel(title:"OUTPUT",badge:outputStatus,content:outputArea))
        status.font = .monospacedSystemFont(ofSize:11,weight:.regular)
        status.textColor = VDONHighlight.muted
        let bottom = row([status,fill(),caption("VDON  •  Local interpreter")])
        for v in [tools,divider,bottom] { v.translatesAutoresizingMaskIntoConstraints = false; base.addSubview(v) }
        NSLayoutConstraint.activate([
            tools.leadingAnchor.constraint(equalTo:base.leadingAnchor,constant:14),tools.trailingAnchor.constraint(equalTo:base.trailingAnchor,constant:-14),tools.topAnchor.constraint(equalTo:base.topAnchor,constant:6),tools.heightAnchor.constraint(equalToConstant:51),
            divider.leadingAnchor.constraint(equalTo:base.leadingAnchor),divider.trailingAnchor.constraint(equalTo:base.trailingAnchor),divider.topAnchor.constraint(equalTo:tools.bottomAnchor,constant:4),divider.bottomAnchor.constraint(equalTo:bottom.topAnchor,constant:-4),
            bottom.leadingAnchor.constraint(equalTo:base.leadingAnchor,constant:15),bottom.trailingAnchor.constraint(equalTo:base.trailingAnchor,constant:-15),bottom.bottomAnchor.constraint(equalTo:base.bottomAnchor,constant:-5),bottom.heightAnchor.constraint(equalToConstant:24)
        ])
        return base
    }
    private func menu() {
        let main = NSMenu()
        let appItem = NSMenuItem(), fileItem = NSMenuItem(), editItem = NSMenuItem(), executionItem = NSMenuItem()
        main.addItem(appItem); main.addItem(fileItem); main.addItem(editItem); main.addItem(executionItem)
        let app = NSMenu(title:"VDON Studio")
        app.addItem(withTitle:"Quit VDON Studio",action:#selector(NSApplication.terminate(_:)),keyEquivalent:"q")
        appItem.submenu = app
        func add(_ menu:NSMenu,_ title:String,_ action:Selector,_ key:String,_ mods:NSEvent.ModifierFlags = .command) {
            let item = NSMenuItem(title:title,action:action,keyEquivalent:key)
            item.keyEquivalentModifierMask = mods
            item.target = self
            menu.addItem(item)
        }
        let fileMenu = NSMenu(title:"File")
        add(fileMenu,"New",#selector(new(_:)),"n")
        add(fileMenu,"Open…",#selector(open(_:)),"o")
        add(fileMenu,"Save",#selector(save(_:)),"s")
        add(fileMenu,"Save As…",#selector(saveAs(_:)),"s",[.command,.shift])
        add(fileMenu,"Open Example",#selector(example(_:)),"")
        fileItem.submenu = fileMenu
        let edit = NSMenu(title:"Edit")
        [
            ("Undo","undo:","z",NSEvent.ModifierFlags.command),
            ("Redo","redo:","z",[.command,.shift]),
            ("Cut","cut:","x",.command),("Copy","copy:","c",.command),
            ("Paste","paste:","v",.command),("Select All","selectAll:","a",.command)
        ].forEach { title,action,key,mods in
            let i = NSMenuItem(title:title,action:NSSelectorFromString(action),keyEquivalent:key)
            i.keyEquivalentModifierMask = mods
            edit.addItem(i)
        }
        editItem.submenu = edit
        let execution = NSMenu(title:"Run")
        add(execution,"Run VDON",#selector(run(_:)),"r")
        executionItem.submenu = execution
        NSApp.mainMenu = main
    }
    private var dirty: Bool { editor.string != lastSaved }
    private func statusLine(_ message: String? = nil) {
        window.isDocumentEdited = dirty
        fileName.stringValue = file?.lastPathComponent ?? (editor.string == starterText ? "Starter.vdon" : "Untitled.vdon")
        status.stringValue = message ?? (dirty ? "Unsaved changes" : "Ready")
    }
    private func updateColors(_ view: NSTextView) { if let storage = view.textStorage { VDONHighlight.apply(to:storage) } }
    func textDidChange(_ notification: Notification) {
        statusLine()
        recolor?.cancel()
        let task = DispatchWorkItem { [weak self] in
            if let self { self.updateColors(self.editor) }
        }
        recolor = task
        DispatchQueue.main.asyncAfter(deadline:.now()+0.07,execute:task)
    }
    func textView(_ textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if commandSelector == #selector(NSResponder.insertTab(_:)) { textView.insertText("  ", replacementRange:textView.selectedRange()); return true }
        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            let s = textView.string as NSString
            let c = textView.selectedRange().location
            let prefix = s.substring(to:min(c,s.length)).components(separatedBy:"\n").last ?? ""
            var spaces = String(prefix.prefix { $0 == " " })
            if prefix.hasSuffix(":") || prefix.trimmingCharacters(in:.whitespaces) == "-" { spaces += "  " }
            textView.insertText("\n"+spaces,replacementRange:textView.selectedRange()); return true
        }
        return false
    }
    private func setSource(_ text:String,url:URL?) {
        recolor?.cancel()
        editor.string = text
        editor.undoManager?.removeAllActions()
        editor.setSelectedRange(NSRange(location:0,length:0))
        file = url
        lastSaved = text
        updateColors(editor)
        statusLine()
    }
    private func discardAllowed() -> Bool {
        if !dirty { return true }
        let alert = NSAlert()
        alert.messageText = "Discard unsaved changes?"
        alert.informativeText = "Save the current document first if you want to keep it."
        alert.addButton(withTitle:"Keep Editing")
        alert.addButton(withTitle:"Discard Changes")
        return alert.runModal() == .alertSecondButtonReturn
    }
    private func load(_ url: URL) {
        do {
            let fileHandle = try FileHandle(forReadingFrom:url)
            defer { try? fileHandle.close() }
            let data = try fileHandle.read(upToCount:maxSource+1) ?? Data()
            guard data.count<=maxSource, let text=String(data:data,encoding:.utf8) else {
                statusLine("Choose a UTF-8 VDON file under 2 MiB."); return
            }
            setSource(text,url:url)
        } catch { statusLine(error.localizedDescription) }
    }
    @objc private func new(_ sender:Any?) { if discardAllowed() { setSource("",url:nil) } }
    @objc private func example(_ sender:Any?) { if discardAllowed() { setSource(starterText,url:nil); run(nil) } }
    @objc private func open(_ sender:Any?) {
        let picker = NSOpenPanel()
        picker.allowedContentTypes = [vdon]
        picker.allowsMultipleSelection = false
        picker.canChooseDirectories = false
        if picker.runModal() == .OK, let url = picker.url, discardAllowed() { load(url) }
    }
    @objc private func save(_ sender:Any?) {
        if let file { write(file) } else { saveAs(sender) }
    }
    @objc private func saveAs(_ sender:Any?) {
        let picker = NSSavePanel()
        picker.allowedContentTypes = [vdon]
        picker.canCreateDirectories = true
        picker.nameFieldStringValue = file?.lastPathComponent ?? "Untitled.vdon"
        if picker.runModal() == .OK, let url = picker.url { write(url) }
    }
    private func write(_ url:URL) {
        do {
            try Data(editor.string.utf8).write(to:url,options:.atomic)
            lastSaved = editor.string
            file = url
            statusLine("Saved locally")
        } catch { statusLine(error.localizedDescription) }
    }
    @objc private func run(_ sender:Any?) {
        guard !running else { return }
        running = true
        runButton.isEnabled = false
        outputStatus.stringValue = "Running…"
        outputStatus.textColor = VDONHighlight.muted
        let source = editor.string
        let started = Date()
        DispatchQueue.global(qos:.userInitiated).async {
            let result = interpret(source)
            DispatchQueue.main.async { self.showRun(result, started: started) }
        }
    }
    private func showRun(_ result:RunReport, started:Date) {
        running = false
        runButton.isEnabled = true
        output.string = result.output
        if result.status == 0 {
            updateColors(output)
            outputStatus.stringValue = String(format:"Done • %.0f ms",Date().timeIntervalSince(started)*1000)
            outputStatus.textColor = VDONHighlight.accent
        } else {
            output.textColor = errorColor
            outputStatus.stringValue = "Check your script"
            outputStatus.textColor = errorColor
        }
        output.scrollToBeginningOfDocument(nil)
        if smoke {
            let good = result.status == 0 && output.string.contains("steel-crane")
            print(good ? "GUI smoke: bundled native VDON interpreter returned steel-crane" : "GUI smoke failed: "+result.output)
            fflush(stdout)
            exit(good ? 0 : 1)
        }
    }
}
@main enum StudioMain {
    static func main() {
        if CommandLine.arguments.contains("--self-test") {
            let result = interpret(starter())
            print(result.output)
            exit(result.status == 0 && result.output.contains("steel-crane") ? 0 : 1)
        }
        let app = NSApplication.shared
        let studio = Studio()
        app.setActivationPolicy(.regular)
        app.delegate = studio
        app.run()
    }
}
