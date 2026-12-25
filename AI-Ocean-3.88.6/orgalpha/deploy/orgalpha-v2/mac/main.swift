import AppKit
import Darwin
import UniformTypeIdentifiers

private enum LaunchMode {
  case foreground, background, check, diagnostic

  init(arguments: [String]) {
    if arguments.contains("--check") { self = .check }
    else if arguments.contains("--background") {
      self = arguments.contains("--diagnose") ? .diagnostic : .background
    } else { self = .foreground }
  }

  var headless: Bool { self == .check || self == .diagnostic }
}

private enum Failure: String, Error {
  case config, occupied, startup, `import`, stopped, shutdown, browser, renew, version, upgrade, restored

  var message: String {
    switch self {
    case .version: return "另一构建版本正在运行。请先从菜单栏退出该版本，再打开本应用。"
    case .renew: return "设备配置未更新。请检查文件权限、中心地址、网络和新授权，然后重新选择文件。"
    case .upgrade: return "更新未完成。请检查所选版本、发布签名、应用摘要和目录权限，并确认其他版本已退出。"
    case .restored: return "新版应用未能打开，已恢复原版本。请重新打开工作台。"
    case .config: return "本机设备配置无效，请检查配置文件和目录权限。"
    case .occupied: return "本机端口已被占用，请检查端口设置。"
    case .startup: return "本机服务启动失败，请检查应用是否完整。"
    case .import: return "设备配置导入失败，请选择管理员签发的原始 client.json 并检查文件权限。"
    case .stopped: return "本机服务意外退出，请重新打开企业甲投放工作台。"
    case .shutdown: return "本机服务未正常关闭，请先核对未完成的操作。"
    case .browser: return "无法打开工作台，请检查默认浏览器设置。"
    }
  }
}

private enum Reply {
  case needsImport
  case imported
  case confirm(String, String)
  case available(String, String)
  case updated
  case shared(URL)
  case owner(URL)
  case error(Failure)

  static func parse(_ data: Data, importing: Bool) throws -> Reply {
    let fields = try JSONDecoder().decode([String: String].self, from: data)
    // JSONDecoder 会合并重名字段，握手中的键和值均不含引号或逗号。
    guard data.lazy.filter({ $0 == UInt8(ascii: "\"") }).count == 4 * fields.count,
      data.lazy.filter({ $0 == UInt8(ascii: ",") }).count == fields.count - 1
    else { throw Failure.startup }
    switch (fields["state"], fields.count) {
    case ("import", 1) where !importing: return .needsImport
    case ("imported", 1) where importing: return .imported
    case ("confirm", 3) where importing:
      guard let action = fields["action"], ["renew", "repair"].contains(action),
        let code = fields["challenge"], code.wholeMatch(of: /[a-f0-9]{64}/) != nil
      else { throw Failure.renew }
      return .confirm(action, code)
    case ("available", 3) where importing, ("updated", 2) where importing:
      guard let build = fields["build"], build.wholeMatch(of: /(?:2[.][78]|3[.](?:[1-35]|8[0-8]))[.](?:0|[1-9][0-9]{0,3})/) != nil ||
        fields["state"] == "updated" && build == "2.2.1"
      else { throw Failure.upgrade }
      if fields["state"] == "updated" { return .updated }
      guard let digest = fields["sha256"], digest.wholeMatch(of: /[a-f0-9]{64}/) != nil else { throw Failure.upgrade }
      return .available(build, digest)
    case ("error", 2):
      guard let reason = fields["reason"], let failure = Failure(rawValue: reason),
        [.config, .occupied, .startup, .import, .version, .renew, .upgrade].contains(failure)
      else { throw Failure.startup }
      return .error(failure)
    case ("owner", 2), ("shared", 2):
      let prefix = "http://127.0.0.1:"
      guard !importing, let text = fields["url"],
        let port = UInt16(text.dropFirst(prefix.count)), port > 0, port != 4328, port != 4338,
        text == prefix + String(port), let url = URL(string: text)
      else { throw Failure.startup }
      return fields["state"] == "owner" ? .owner(url) : .shared(url)
    default: throw Failure.startup
    }
  }
}

private struct MenuStatus: Decodable, Equatable {
  enum Issue: String, Decodable { case ok, center, credential }
  let issue: Issue
  let pending, unread, risks: UInt32

  var badge: String {
    if issue != .ok { return " !" }
    let total = Int(pending) + Int(unread) + Int(risks)
    return total == 0 ? "" : total > 99 ? " 99+" : " \(total)"
  }

  var details: [String] {
    var items: [String] = []
    if issue == .center { items.append("中心连接或服务异常") }
    if issue == .credential { items.append("凭据或设备授权失效") }
    if pending > 0 { items.append("待核 \(pending) 笔") }
    if unread > 0 { items.append("未确认告警 \(unread) 条") }
    if risks > 0 { items.append("风险提醒 \(risks) 条") }
    return items
  }
}

private struct UpdateStatus: Decodable {
  enum State: String, Decodable { case checking, current, ready, busy, error, install, skipped, location }
  let update: State
  let build: String?
  let notes: String?

  static func supports(_ build: String) -> Bool {
    build.wholeMatch(of: /2[.]8[.](?:0|[1-9][0-9]{0,3})/) != nil
  }

  var description: String {
    let version = build.map { " " + $0 } ?? ""
    switch update {
    case .checking: return "正在检查在线更新…"
    case .current: return "已是最新版本"
    case .ready: return "新版本" + version + " 已就绪"
    case .busy: return "工作台正在使用，暂缓安装" + version
    case .error: return "在线更新失败，请稍后重试"
    case .location: return "更新已暂停，请退出并将应用移到 ~/Applications 后重新打开"
    case .install: return "正在安装" + version + "…"
    case .skipped: return "已跳过自动安装" + version
    }
  }
}

@MainActor
private final class Session {
  private let process = Process()
  private let input = Pipe()
  private var timedOut = false
  private var polling: Task<Void, Never>?
  private var onStatus: ((MenuStatus) -> Void)?
  private var onUpdate: ((UpdateStatus) -> Void)?
  private(set) var closing = false

  var active: Bool { process.isRunning && !closing }
  var pid: Int32 { process.processIdentifier }

  private func configure(args: [String], output: Pipe) throws {
    let bundle = Bundle.main
    let contents = bundle.bundleURL.resolvingSymlinksInPath().appending(path: "Contents")
    let desktop = contents.appending(path: "Resources/Desktop")
    let executable = contents.appending(path: "Helpers/node")
    let script = desktop.appending(path: "scripts/orgalpha-mac-session.mjs")
    let environment = ProcessInfo.processInfo.environment
    guard bundle.bundleIdentifier == "invalid.example.ai-ocean.orgalpha-v2-launcher",
      bundle.object(forInfoDictionaryKey: "OrgalphaProtocol") as? String == "2.0",
      let mode = bundle.object(forInfoDictionaryKey: "OrgalphaUpdateMode") as? String,
      ["manual", "signed"].contains(mode),
      let home = environment["HOME"], home.hasPrefix("/"), home != "/", !home.contains(":")
    else { throw Failure.startup }
    for url in [executable, script] {
      guard url.resolvingSymlinksInPath().path == url.path,
        try url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true
      else { throw Failure.startup }
    }

    var allowed = [
      "HOME": home,
      "PATH": "\(home)/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    ]
    if let temporary = environment["TMPDIR"], temporary.hasPrefix("/") {
      allowed["TMPDIR"] = temporary
    }
    process.executableURL = executable
    process.currentDirectoryURL = desktop
    process.arguments = [script.path] + args
    process.environment = allowed
    process.standardInput = input
    process.standardOutput = output
    process.standardError = FileHandle.nullDevice
  }

  func close() {
    guard !closing else { return }
    closing = true
    polling?.cancel()
    onStatus = nil
    onUpdate = nil
    try? input.fileHandleForWriting.close()
  }

  @discardableResult
  func send(_ command: Character) -> Bool {
    guard active else { return false }
    do {
      try input.fileHandleForWriting.write(contentsOf: Data(String(command).utf8))
      return true
    } catch { return false }
  }

  func monitor(automatic: Bool?, status: @escaping (MenuStatus) -> Void, update: @escaping (UpdateStatus) -> Void) {
    guard active, polling == nil else { return }
    onStatus = status
    onUpdate = update
    if let automatic { send(automatic ? "+" : "-") }
    polling = Task { [weak self] in
      while !Task.isCancelled, self?.send("?") == true {
        try? await Task.sleep(for: .seconds(60))
      }
    }
  }

  func run(args: [String], onReady: (URL) -> Void) async -> Reply {
    let output = Pipe()
    let menu = args == ["--menu"]
    let launching = args.isEmpty || menu
    let failure: Failure = launching ? .startup : .import
    do {
      try configure(args: args, output: output)
      try process.run()
    } catch {
      return .error(failure)
    }

    let timeout = Task {
      if ["--install", "--install-online", "--rollback"].contains(args.first ?? "") { return }
      try await Task.sleep(for: .seconds(30))
      guard !Task.isCancelled, process.isRunning else { return }
      timedOut = true
      close()
      process.terminate()
    }
    defer {
      timeout.cancel()
      polling?.cancel()
    }

    let reader = output.fileHandleForReading
    var line = Data()
    var response: Reply?
    var previous: MenuStatus?
    do {
      for try await byte in reader.bytes {
        guard response == nil || menu && polling != nil, byte != UInt8(ascii: "\r") else { throw failure }
        if byte != UInt8(ascii: "\n") {
          guard line.count < (response == nil ? 1024 : 4096) else { throw failure }
          line.append(byte)
          continue
        }
        defer { line.removeAll(keepingCapacity: true) }
        if response != nil {
          guard case .owner = response, active else { continue }
          if let summary = try? JSONDecoder().decode(MenuStatus.self, from: line) {
            if previous != summary { onStatus?(summary) }
            previous = summary
          } else {
            let event = try JSONDecoder().decode(UpdateStatus.self, from: line)
            if let build = event.build, !UpdateStatus.supports(build) {
              if event.update == .install { send("C") }
              onUpdate?(UpdateStatus(update: .error, build: nil, notes: nil))
            } else {
              onUpdate?(event)
            }
          }
          continue
        }
        let parsed = try Reply.parse(line, importing: !launching)
        response = parsed
        if case .owner(let url) = parsed {
          timeout.cancel()
          if active { onReady(url) }
        }
      }
    } catch {
      response = nil
      close()
    }
    try? reader.close()
    await Task.detached { [process] in process.waitUntilExit() }.value
    guard !timedOut, let response else { return .error(failure) }
    let success = process.terminationReason == .exit && process.terminationStatus == 0
    switch response {
    case .error: return success ? .error(failure) : response
    case .owner:
      guard closing else { return .error(.stopped) }
      return success ? response : .error(.shutdown)
    default: return success ? response : .error(failure)
    }
  }
}

@MainActor
private final class Launcher: NSObject, NSApplicationDelegate, NSMenuDelegate {
  private let mode: LaunchMode
  private let executable = Bundle.main.executablePath
  private var openRequested: Bool
  private var waitingForUser = false
  private var signals: [DispatchSourceSignal] = []
  private var session: Session?
  private var status: NSStatusItem?
  private var address: URL?
  private var panel: NSOpenPanel?
  private var pending: [String] = []
  private let title = Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? "企业甲投放工作台"
  private let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "未知"
  private var online: Bool {
    Bundle.main.object(forInfoDictionaryKey: "OrgalphaUpdateMode") as? String == "signed" && UpdateStatus.supports(build)
  }
  private let automaticKey = "OrgalphaAutomaticallyInstallUpdates"
  private var pausedAfterFailure = false
  private var checkingRestart = CommandLine.arguments.contains("--after-online-update")
  private var automatic: Bool {
    get { !pausedAfterFailure && (UserDefaults.standard.object(forKey: automaticKey) as? Bool ?? true) }
    set {
      pausedAfterFailure = false
      UserDefaults.standard.set(newValue, forKey: automaticKey)
    }
  }
  private var updateItem: NSMenuItem?
  private var checkItem: NSMenuItem?
  private var installItem: NSMenuItem?
  private var notesItem: NSMenuItem?
  private var releaseNotes: (version: String?, text: String)?
  private var menuOpen = false
  private var installRequested = false
  private var choosingReplacement = false
  private var updateFailed = false

  private enum Termination {
    case running, requested, system
  }
  private var termination = Termination.running

  init(mode: LaunchMode) {
    self.mode = mode
    openRequested = mode == .foreground
    super.init()
    for number in [SIGTERM, SIGINT, SIGHUP] {
      signal(number, SIG_IGN)
      let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
      source.setEventHandler { [weak self] in self?.quit() }
      source.resume()
      signals.append(source)
    }
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    Task { await start() }
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool
  {
    reopen()
    return false
  }

  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    guard let session else { return .terminateNow }
    termination = .system
    status?.button?.isEnabled = false
    session.close()
    return .terminateLater
  }

  @objc private func quit() {
    if mode.headless {
      guard let session else { report(.error(.startup)) }
      session.close()
    } else if let session {
      guard termination == .running else { return }
      termination = .requested
      status?.button?.isEnabled = false
      session.close()
    } else {
      NSApp.terminate(nil)
    }
  }

  @objc private func reopen() {
    guard termination == .running else { return }
    if let panel {
      NSApp.activate()
      panel.makeKeyAndOrderFront(nil)
      return
    }
    if let address, session?.active == true { return open(address) }
    openRequested = true
    guard waitingForUser else { return }
    waitingForUser = false
    status?.button?.isEnabled = false
    Task { await start() }
  }

  private func open(_ url: URL) {
    if !NSWorkspace.shared.open(url) { alert(.browser) }
  }

  private func alert(_ failure: Failure) {
    let alert = NSAlert()
    alert.messageText = title
    alert.informativeText = failure.message
    alert.addButton(withTitle: "好")
    NSApp.activate()
    alert.runModal()
  }

  private func ready(_ url: URL) {
    if mode == .check {
      session?.close()
      return
    }
    checkingRestart = false
    address = url
    if mode == .diagnostic {
      guard let session, !openRequested else { exit(EXIT_FAILURE) }
      let line = "后台服务已就绪 \(session.pid) \(url.absoluteString)\n"
      FileHandle.standardOutput.write(Data(line.utf8))
      return
    }
    showMenu(prompt: nil)
    session?.monitor(automatic: online ? automatic : nil) { [weak button = status?.button, title] summary in
      button?.title = "企业甲" + summary.badge
      button?.toolTip = ([title] + summary.details).joined(separator: " · ")
    } update: { [weak self] event in
      self?.receive(event)
    }
    if openRequested { open(url) }
    openRequested = false
  }

  private func showMenu(prompt: String?) {
    waitingForUser = prompt != nil
    if let status { NSStatusBar.system.removeStatusItem(status) }
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    item.button?.image = NSImage(
      systemSymbolName: "mountain.2.fill", accessibilityDescription: "企业甲投放工作台")
    item.button?.imagePosition = .imageLeading
    item.button?.title = "企业甲"
    item.button?.toolTip = title
    let menu = NSMenu()
    menu.delegate = self
    menuOpen = false
    menu.autoenablesItems = false
    menu.addItem(withTitle: "当前版本 " + build, action: nil, keyEquivalent: "").isEnabled = false
    menu.addItem(withTitle: prompt ?? "打开企业甲投放工作台", action: #selector(reopen), keyEquivalent: "o").target = self
    if !waitingForUser {
      menu.addItem(.separator())
      menu.addItem(withTitle: "更新设备授权…", action: #selector(renew), keyEquivalent: "").target = self
      menu.addItem(withTitle: "绑定企业甲浏览器档案…", action: #selector(bindProfile), keyEquivalent: "").target = self
      menu.addItem(withTitle: "使用个人 GPT…", action: #selector(personalGPT), keyEquivalent: "").target = self
      menu.addItem(.separator())
      if online {
        installRequested = false
        updateItem = menu.addItem(withTitle: updateFailed ? "更新未完成，本次已暂停自动安装" : "等待检查在线更新", action: nil, keyEquivalent: "")
        updateItem?.isEnabled = false
        updateFailed = false
        checkItem = menu.addItem(withTitle: "检查在线更新", action: #selector(checkOnline), keyEquivalent: "")
        checkItem?.target = self
        let toggle = menu.addItem(withTitle: "空闲时自动安装更新", action: #selector(toggleAutomatic), keyEquivalent: "")
        toggle.target = self
        toggle.state = automatic ? .on : .off
        installItem = menu.addItem(withTitle: "立即安装并重启", action: #selector(installOnline), keyEquivalent: "")
        installItem?.target = self
        installItem?.isEnabled = false
        notesItem = menu.addItem(withTitle: "查看更新日志…", action: #selector(showNotes), keyEquivalent: "")
        notesItem?.target = self
        notesItem?.isEnabled = releaseNotes != nil
        menu.addItem(.separator())
      }
      menu.addItem(withTitle: "检查本地更新…", action: #selector(upgrade), keyEquivalent: "").target = self
      menu.addItem(withTitle: "回退上个版本…", action: #selector(rollback), keyEquivalent: "").target = self
    }
    menu.addItem(.separator())
    menu.addItem(withTitle: "退出企业甲投放工作台", action: #selector(quit), keyEquivalent: "q").target = self
    item.menu = menu
    status = item
  }

  func menuWillOpen(_ menu: NSMenu) { menuOpen = true }
  func menuDidClose(_ menu: NSMenu) { menuOpen = false }

  private var canRestart: Bool {
    termination == .running && session?.active == true && address != nil && pending.isEmpty
  }

  private var canBeginAction: Bool {
    canRestart && !choosingReplacement && panel == nil && NSApp.modalWindow == nil
  }

  @objc private func toggleAutomatic(_ item: NSMenuItem) {
    guard canRestart else { return }
    automatic.toggle()
    item.state = automatic ? .on : .off
    session?.send(automatic ? "+" : "-")
  }

  @objc private func checkOnline() {
    guard canRestart, checkItem?.isEnabled == true, session?.send("!") == true else { return }
    receive(UpdateStatus(update: .checking, build: nil, notes: nil))
  }

  @objc private func installOnline() {
    guard canBeginAction, installItem?.isEnabled == true, session?.send("I") == true else { return }
    installRequested = true
    updateItem?.title = "正在确认工作台是否空闲…"
    checkItem?.isEnabled = false
    installItem?.isEnabled = false
  }

  private func receive(_ event: UpdateStatus) {
    let version = event.build ?? (event.update == .current ? build : nil)
    if let notes = event.notes, !notes.isEmpty {
      releaseNotes = (version, notes)
    } else if let version, version != releaseNotes?.version {
      releaseNotes = nil
    }
    notesItem?.isEnabled = releaseNotes != nil
    updateItem?.title = event.description
    checkItem?.isEnabled = event.update != .checking
    installItem?.isEnabled = [.ready, .busy, .skipped].contains(event.update)
    guard event.update != .checking else { return }
    let manual = installRequested
    installRequested = false
    guard event.update == .install else { return }
    guard let version = event.build, automatic || manual, canBeginAction, !menuOpen else {
      session?.send("C")
      updateItem?.title = "已暂缓安装更新"
      installItem?.isEnabled = event.build != nil
      return
    }
    restart(["--install-online", version])
  }

  @objc private func showNotes() {
    guard canBeginAction, let releaseNotes else { return }
    let dialog = NSAlert()
    dialog.messageText = "更新日志" + (releaseNotes.version.map { " " + $0 } ?? "")
    let scroll = NSTextView.scrollableTextView()
    scroll.frame = NSRect(x: 0, y: 0, width: 420, height: 220)
    if let text = scroll.documentView as? NSTextView {
      text.isEditable = false
      text.font = .systemFont(ofSize: NSFont.systemFontSize)
      text.string = releaseNotes.text
    }
    dialog.accessoryView = scroll
    dialog.addButton(withTitle: "好")
    NSApp.activate()
    dialog.runModal()
  }

  private func chooseFile(application: Bool) async -> URL? {
    let picker = NSOpenPanel()
    picker.message = application ? "请选择管理员发布的企业甲工作台应用。" : "请选择企业甲管理员为本机签发的设备配置文件 client.json。"
    picker.prompt = application ? "检查更新" : "选择"
    picker.allowedContentTypes = application ? [.applicationBundle] : [.json]
    picker.canChooseFiles = true
    picker.canChooseDirectories = false
    picker.allowsMultipleSelection = false
    picker.resolvesAliases = false
    panel = picker
    defer { panel = nil }
    NSApp.activate()
    guard await picker.begin() == .OK else { return nil }
    guard let url = picker.url, url.isFileURL, url.path.hasPrefix("/"),
      application ? url.pathExtension == "app" : url.lastPathComponent == "client.json"
    else {
      alert(application ? .upgrade : .import)
      return nil
    }
    return url
  }

  private func ask(_ text: String, button: String, field: NSTextField?) -> Bool {
    let dialog = NSAlert()
    dialog.messageText = title
    dialog.informativeText = text
    dialog.accessoryView = field
    dialog.addButton(withTitle: "取消")
    dialog.addButton(withTitle: button)
    NSApp.activate()
    dialog.window.initialFirstResponder = field
    return dialog.runModal() == .alertSecondButtonReturn
  }

  private func restart(_ args: [String]) {
    guard canRestart else { return }
    pending = args
    openRequested = args.first != "--install-online"
    status?.button?.isEnabled = false
    status?.button?.title = "企业甲"
    status?.button?.toolTip = title
    address = nil
    session?.close()
  }

  private func preview(_ args: [String]) async -> Reply {
    let request = Session()
    return await request.run(args: args, onReady: { _ in })
  }

  private func replacement() async -> [String]? {
    guard let url = await chooseFile(application: false) else { return nil }
    let args = ["--renew", url.path]
    switch await preview(args) {
    case .confirm(let action, let code):
      let label = action == "repair" ? "修复损坏的设备配置" : "替换现有设备授权"
      guard ask("确认" + label + "？企业甲中心验证通过后，工作台会重启。更换设备授权后请重新绑定企业甲浏览器档案。", button: "确认更新", field: nil)
      else { return nil }
      return args + ["--confirm", code]
    case .imported:
      let notice = NSAlert()
      notice.messageText = "本机已使用所选设备授权。"
      notice.runModal()
    default: alert(.renew)
    }
    return nil
  }

  @objc private func renew() {
    guard canBeginAction else { return }
    choosingReplacement = true
    Task {
      defer { choosingReplacement = false }
      if let args = await replacement() { restart(args) }
    }
  }

  @objc private func bindProfile() {
    guard canBeginAction else { return }
    let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 340, height: 24))
    field.placeholderString = "浏览器档案编号"
    guard ask("请输入本机企业甲专用的浏览器档案编号。留空并保存可解除绑定。保存后工作台将重新启动。", button: "保存", field: field) else { return }
    let value = field.stringValue
    if value.isEmpty {
      if ask("确认解除当前浏览器档案绑定？", button: "解除绑定", field: nil) { restart(["--unbind-profile"]) }
      return
    }
    restart(["--bind-profile", value])
  }

  @objc private func personalGPT() {
    guard canBeginAction else { return }
    if ask("切换至本机个人 GPT 后，原共享登录仍会保留。重启后请在工作台点击“连接 GPT”，按提示登录个人账号。", button: "使用个人登录", field: nil) {
      restart(["--personal-gpt"])
    }
  }

  @objc private func upgrade() {
    guard canBeginAction else { return }
    choosingReplacement = true
    Task {
      defer { choosingReplacement = false }
      guard let url = await chooseFile(application: true) else { return }
      var args = [url.path]
      if Bundle.main.object(forInfoDictionaryKey: "OrgalphaUpdateTeam") == nil {
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 380, height: 24))
        guard ask("请粘贴管理员另行提供的应用目录 SHA-256。请勿使用 ZIP 摘要。", button: "校验", field: field) else { return }
        args.append(field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines))
      }
      guard case .available(let build, let digest) = await preview(["--check-update"] + args) else { return alert(.upgrade) }
      if ask("已验证企业甲工作台 " + build + "。确认安装并重新启动？当前版本将保留供回退。", button: "安装", field: nil) {
        restart(["--install", url.path, digest])
      }
    }
  }

  @objc private func rollback() {
    guard canBeginAction else { return }
    if ask("确认恢复上一个已验证的应用版本并重新启动？本机设备配置和个人登录将保留。", button: "回退", field: nil) {
      restart(["--rollback"])
    }
  }

  private func relaunchBackground(checkRestart: Bool = false) {
    guard let executable else { return }
    var arguments = [strdup(executable), strdup("--background")]
    if checkRestart { arguments.append(strdup("--after-online-update")) }
    arguments.append(nil)
    defer { for argument in arguments { free(argument) } }
    guard arguments[0] != nil, arguments[1] != nil else { return }
    // 保留登录项监管的进程号，避免另起应用后原登录项正常退出。
    _ = execv(executable, arguments)
  }

  func start() async {
    var args: [String] = []
    var imported = false
    var restoringOnline = false
    while termination == .running {
      let current = Session()
      session = current
      let request = !mode.headless && args.isEmpty ? ["--menu"] : args
      let result = await current.run(args: request, onReady: ready)
      session = nil
      if mode.headless { report(result) }
      if termination != .running {
        if case .error(.shutdown) = result, mode == .foreground, pending.first != "--install-online" { alert(.shutdown) }
        if termination == .system {
          NSApp.reply(toApplicationShouldTerminate: true)
        } else {
          NSApp.terminate(nil)
        }
        return
      }
      if checkingRestart, case .error(.startup) = result {
        checkingRestart = false
        restoringOnline = true
        args = ["--rollback"]
        continue
      }
      if args.first == "--install-online" || restoringOnline {
        if case .updated = result {
          relaunchBackground(checkRestart: !restoringOnline)
          if !restoringOnline {
            restoringOnline = true
            args = ["--rollback"]
            continue
          }
        }
        restoringOnline = false
        args = []
        updateFailed = true
        pausedAfterFailure = true
        continue
      }
      if pending.first == "--install-online", case .error = result {
        pending = []
        updateFailed = true
        pausedAfterFailure = true
        continue
      }
      if updateFailed && !openRequested {
        return showMenu(prompt: "更新未完成，重新连接工作台…")
      }
      if mode == .background {
        switch result {
        case .error(.stopped), .error(.startup), .error(.shutdown):
          exit(EXIT_FAILURE)
        case .shared(let url):
          if openRequested { open(url) }
          openRequested = false
          return showMenu(prompt: "打开工作台（其他进程运行中）")
        case .error(let error) where error == .occupied || error == .version:
          if openRequested { alert(error) }
          openRequested = false
          return showMenu(prompt: "重新连接工作台…")
        default: break
        }
      }
      switch result {
      case .needsImport:
        guard !imported else {
          alert(.config)
          return quit()
        }
        guard openRequested, let selected = await chooseFile(application: false) else {
          if mode == .foreground { return quit() }
          openRequested = false
          return showMenu(prompt: "导入设备配置…")
        }
        args = ["--import", selected.path]
      case .imported:
        imported = true
        args = []
      case .shared(let url):
        open(url)
        return quit()
      case .owner:
        guard !pending.isEmpty else { return quit() }
        args = pending
        pending = []
      case .updated:
        if mode == .background {
          relaunchBackground()
          if args.first == "--install", case .updated = await preview(["--rollback"]) {
            relaunchBackground()
          }
          exit(EXIT_FAILURE)
        }
        let options = NSWorkspace.OpenConfiguration()
        options.createsNewApplicationInstance = true
        do { _ = try await NSWorkspace.shared.openApplication(at: Bundle.main.bundleURL, configuration: options) }
        catch {
          if args.first == "--install", case .updated = await preview(["--rollback"]) {
            alert(.restored)
          } else {
            alert(.startup)
          }
        }
        return quit()
      case .confirm, .available:
        alert(.startup)
        return quit()
      case .error(.config):
        guard openRequested, let replacement = await replacement() else {
          if mode == .foreground { return quit() }
          openRequested = false
          return showMenu(prompt: "修复设备配置…")
        }
        args = replacement
      case .error(let error):
        alert(error)
        if mode == .background { openRequested = false }
        if mode == .background && args.first == "--import" { return showMenu(prompt: "导入设备配置…") }
        guard !args.isEmpty, args.first != "--import", status != nil else { return quit() }
        args = []
      }
    }
  }

  private func report(_ result: Reply) -> Never {
    switch result {
    case .needsImport: print("本机尚未配置企业甲设备。")
    case .shared: print("已核实本机已有的企业甲服务。")
    case .owner: print("已启动并关闭本次创建的企业甲服务。")
    case .error(let error):
      print(error.message)
      exit(EXIT_FAILURE)
    case .imported, .confirm, .updated, .available:
      print(Failure.startup.message)
      exit(EXIT_FAILURE)
    }
    exit(EXIT_SUCCESS)
  }
}

MainActor.assumeIsolated {
  signal(SIGPIPE, SIG_IGN)
  let mode = LaunchMode(arguments: Array(CommandLine.arguments.dropFirst()))
  let launcher = Launcher(mode: mode)
  if mode.headless {
    Task { await launcher.start() }
    dispatchMain()
  }
  let app = NSApplication.shared
  app.setActivationPolicy(.accessory)
  app.delegate = launcher
  withExtendedLifetime(launcher) { app.run() }
}
