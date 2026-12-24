// KepCup 电源特权 helper（macOS LaunchDaemon）。
//
// 常驻 root，监听 Unix domain socket：
//   /var/run/app.kepcup.power-helper.sock
// 只接受固定白名单动作（shutdown / restart / sleep / cancel / status），
// 动作与参数在 helper 内再次严格校验；可执行文件路径与参数写死，不经过 shell。
// socket 属主为安装时记录的授权用户（0600），并对每个连接用 LOCAL_PEERCRED
// 再次核对对端有效 uid。详见 docs/design/70-macos-power-helper.md。

import Foundation
import Darwin

let helperVersion = "1.0.0"
let defaultSocketPath = "/var/run/app.kepcup.power-helper.sock"
let shutdownExecutable = "/sbin/shutdown"
let pmsetExecutable = "/usr/bin/pmset"
let maxRequestBytes = 8192
let maxDelaySeconds = 3600
let defaultDelaySeconds = 60
let connectionTimeoutSeconds = 5

struct HelperFailure: Error {
    let code: String
    let message: String
}

enum PowerAction: String {
    case shutdown
    case restart
    case sleep
    case cancel
    case status
}

struct ParsedRequest {
    let id: String
    let action: PowerAction
    let delaySeconds: Int?
}

struct CommandSpec: Equatable {
    let executable: String
    let arguments: [String]
}

func commandSpec(for action: PowerAction) -> CommandSpec? {
    switch action {
    case .shutdown:
        return CommandSpec(executable: shutdownExecutable, arguments: ["-h", "now"])
    case .restart:
        return CommandSpec(executable: shutdownExecutable, arguments: ["-r", "now"])
    case .sleep:
        return CommandSpec(executable: pmsetExecutable, arguments: ["sleepnow"])
    case .cancel, .status:
        return nil
    }
}

func logLine(_ message: String) {
    let text = "[kepcup-power-helper] \(message)\n"
    if let data = text.data(using: .utf8) {
        FileHandle.standardError.write(data)
    }
}

func encodeJSONLine(_ object: [String: Any]) -> Data? {
    guard JSONSerialization.isValidJSONObject(object),
          let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else {
        return nil
    }
    var line = data
    line.append(0x0a)
    return line
}

func successResponse(id: String?, result: [String: Any]) -> Data {
    var body: [String: Any] = ["ok": true, "result": result]
    if let id = id {
        body["id"] = id
    } else {
        body["id"] = NSNull()
    }
    return encodeJSONLine(body) ?? Data("{\"ok\":false,\"id\":null,\"error\":{\"code\":\"INTERNAL\",\"message\":\"response encoding failed\"}}\n".utf8)
}

func errorResponse(id: String?, code: String, message: String) -> Data {
    var body: [String: Any] = ["ok": false, "error": ["code": code, "message": message]]
    if let id = id {
        body["id"] = id
    } else {
        body["id"] = NSNull()
    }
    return encodeJSONLine(body) ?? Data()
}

func isJSONBool(_ number: NSNumber) -> Bool {
    return CFGetTypeID(number) == CFBooleanGetTypeID()
}

/// 严格解析一行请求（纯函数，`--self-test` 与 socket 服务共用）。
func parseRequest(_ data: Data) -> Result<ParsedRequest, HelperFailure> {
    if data.isEmpty {
        return .failure(HelperFailure(code: "INVALID_REQUEST", message: "请求为空"))
    }
    if data.count > maxRequestBytes {
        return .failure(HelperFailure(code: "INVALID_REQUEST", message: "请求超过大小上限"))
    }
    let object: Any
    do {
        object = try JSONSerialization.jsonObject(with: data, options: [])
    } catch {
        return .failure(HelperFailure(code: "INVALID_REQUEST", message: "请求不是有效 JSON"))
    }
    guard let dict = object as? [String: Any] else {
        return .failure(HelperFailure(code: "INVALID_REQUEST", message: "请求必须是 JSON 对象"))
    }
    let allowedKeys: Set<String> = ["id", "action", "delaySeconds"]
    for key in dict.keys where !allowedKeys.contains(key) {
        return .failure(HelperFailure(code: "INVALID_REQUEST", message: "未知字段：\(key)"))
    }
    guard let id = dict["id"] as? String, !id.isEmpty, id.count <= 128 else {
        return .failure(HelperFailure(code: "INVALID_REQUEST", message: "缺少有效 id"))
    }
    guard let actionRaw = dict["action"] as? String else {
        return .failure(HelperFailure(code: "INVALID_REQUEST", message: "缺少 action"))
    }
    guard let action = PowerAction(rawValue: actionRaw) else {
        return .failure(HelperFailure(code: "UNSUPPORTED_ACTION", message: "不支持的 action"))
    }
    var delaySeconds: Int? = nil
    if let rawDelay = dict["delaySeconds"] {
        if action != .shutdown && action != .restart {
            return .failure(HelperFailure(code: "INVALID_REQUEST", message: "该 action 不接受 delaySeconds"))
        }
        guard let number = rawDelay as? NSNumber, !isJSONBool(number) else {
            return .failure(HelperFailure(code: "INVALID_REQUEST", message: "delaySeconds 必须是整数"))
        }
        let value = number.doubleValue
        guard value.isFinite, value.rounded() == value else {
            return .failure(HelperFailure(code: "INVALID_REQUEST", message: "delaySeconds 必须是整数"))
        }
        guard value >= 0, value <= Double(maxDelaySeconds) else {
            return .failure(HelperFailure(code: "INVALID_REQUEST", message: "delaySeconds 超出范围（0–\(maxDelaySeconds)）"))
        }
        delaySeconds = Int(value)
    }
    return .success(ParsedRequest(id: id, action: action, delaySeconds: delaySeconds))
}

private struct PendingOperation {
    let token: UUID
    let action: PowerAction
    let executeAtMs: Int64
    let delaySeconds: Int
}

/// 会话状态与定时器（串行队列保护）。只持有固定白名单动作与定时器，不接受任意命令。
final class HelperState {
    private let queue = DispatchQueue(label: "app.kepcup.power-helper.state")
    private let allowedUid: uid_t
    private let socketPath: String
    private let dryRun: Bool
    private var pending: PendingOperation? = nil

    init(allowedUid: uid_t, socketPath: String, dryRun: Bool) {
        self.allowedUid = allowedUid
        self.socketPath = socketPath
        self.dryRun = dryRun
    }

    private func pendingObject(_ operation: PendingOperation?) -> Any {
        guard let operation = operation else { return NSNull() }
        return [
            "action": operation.action.rawValue,
            "executeAt": operation.executeAtMs,
            "delaySeconds": operation.delaySeconds,
        ]
    }

    private func pendingSnapshot() -> Any {
        return pendingObject(pending)
    }

    func handle(_ request: ParsedRequest) -> Result<[String: Any], HelperFailure> {
        return queue.sync {
            switch request.action {
            case .status:
                return .success([
                    "helperVersion": helperVersion,
                    "pid": Int(getpid()),
                    "allowedUid": Int(allowedUid),
                    "socketPath": socketPath,
                    "pending": pendingSnapshot(),
                ])
            case .cancel:
                let hadPending = pending != nil
                let previous = pending
                pending = nil
                return .success([
                    "cancelled": hadPending,
                    "previous": pendingObject(previous),
                    "pending": NSNull(),
                ])
            case .shutdown, .restart:
                if pending != nil {
                    return .failure(HelperFailure(code: "ALREADY_PENDING", message: "已有待执行的关机/重启计划，请先取消"))
                }
                let delay = request.delaySeconds ?? defaultDelaySeconds
                guard let spec = commandSpec(for: request.action) else {
                    return .failure(HelperFailure(code: "INVALID_REQUEST", message: "动作无命令定义"))
                }
                let executeAtMs = Int64(Date().timeIntervalSince1970 * 1000) + Int64(delay) * 1000
                let token = UUID()
                pending = PendingOperation(
                    token: token,
                    action: request.action,
                    executeAtMs: executeAtMs,
                    delaySeconds: delay
                )
                // 即使 delay=0 也至少留 50ms，让响应先写回客户端再执行系统命令。
                let fireDelayMs = max(delay * 1000, 50)
                queue.asyncAfter(deadline: .now() + .milliseconds(fireDelayMs)) { [weak self] in
                    self?.fire(token: token, spec: spec)
                }
                return .success([
                    "scheduled": request.action.rawValue,
                    "delaySeconds": delay,
                    "executeAt": executeAtMs,
                    "pending": pendingSnapshot(),
                ])
            case .sleep:
                if pending != nil {
                    return .failure(HelperFailure(code: "ALREADY_PENDING", message: "已有待执行的关机/重启计划，请先取消"))
                }
                guard let spec = commandSpec(for: .sleep) else {
                    return .failure(HelperFailure(code: "INVALID_REQUEST", message: "动作无命令定义"))
                }
                // 休眠无延迟：短暂延后异步执行固定命令，确保响应先写回客户端。
                queue.asyncAfter(deadline: .now() + .milliseconds(50)) { [weak self] in
                    self?.runCommand(spec, action: .sleep)
                }
                return .success(["scheduled": "sleep", "delaySeconds": 0, "executeAt": Int64(Date().timeIntervalSince1970 * 1000)])
            }
        }
    }

    private func fire(token: UUID, spec: CommandSpec) {
        guard let current = pending, current.token == token else { return }
        let action = current.action
        pending = nil
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.runCommand(spec, action: action)
        }
    }

    private func runCommand(_ spec: CommandSpec, action: PowerAction) {
        if dryRun {
            logLine("dry-run: would execute \(spec.executable) \(spec.arguments.joined(separator: " ")) (action=\(action.rawValue))")
            return
        }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: spec.executable)
        process.arguments = spec.arguments
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
            process.waitUntilExit()
            if process.terminationStatus != 0 {
                logLine("command failed for action=\(action.rawValue) status=\(process.terminationStatus)")
            }
        } catch {
            logLine("command launch failed for action=\(action.rawValue): \(error.localizedDescription)")
        }
    }
}

func trimLine(_ data: Data) -> Data {
    var end = data.count
    while end > 0 {
        let byte = data[data.startIndex + end - 1]
        if byte == 0x0a || byte == 0x0d {
            end -= 1
        } else {
            break
        }
    }
    return data.prefix(end)
}

func readRequestLine(fd: Int32) -> Data {
    var buffer = Data()
    var chunk = [UInt8](repeating: 0, count: 1024)
    while buffer.count <= maxRequestBytes {
        let n = recv(fd, &chunk, chunk.count, 0)
        if n <= 0 {
            break
        }
        var newlineIndex: Int? = nil
        for i in 0..<n where chunk[i] == 0x0a {
            newlineIndex = i
            break
        }
        if let newlineIndex = newlineIndex {
            buffer.append(contentsOf: chunk[0..<newlineIndex])
            break
        }
        buffer.append(contentsOf: chunk[0..<n])
    }
    return trimLine(buffer)
}

func sendAll(fd: Int32, data: Data) {
    var offset = 0
    while offset < data.count {
        let written = data.withUnsafeBytes { raw -> Int in
            let base = raw.bindMemory(to: UInt8.self).baseAddress!
            return send(fd, base + offset, data.count - offset, 0)
        }
        if written <= 0 {
            break
        }
        offset += written
    }
}

func handleConnection(fd: Int32, state: HelperState) {
    var timeout = timeval(tv_sec: connectionTimeoutSeconds, tv_usec: 0)
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))

    let raw = readRequestLine(fd: fd)
    // 先从解析结果取 id（错误响应尽量回显 id；非法 id 不回显）。
    var responseId: String? = nil
    if let object = try? JSONSerialization.jsonObject(with: raw, options: []),
       let dict = object as? [String: Any],
       let id = dict["id"] as? String,
       !id.isEmpty, id.count <= 128 {
        responseId = id
    }
    let parsed = parseRequest(raw)
    let response: Data
    switch parsed {
    case .failure(let failure):
        response = errorResponse(id: responseId, code: failure.code, message: failure.message)
    case .success(let request):
        switch state.handle(request) {
        case .failure(let failure):
            response = errorResponse(id: request.id, code: failure.code, message: failure.message)
        case .success(let result):
            response = successResponse(id: request.id, result: result)
        }
    }
    sendAll(fd: fd, data: response)
}

func peerUid(fd: Int32) -> uid_t? {
    var cred = xucred()
    var length = socklen_t(MemoryLayout<xucred>.size)
    if getsockopt(fd, SOL_LOCAL, LOCAL_PEERCRED, &cred, &length) != 0 {
        return nil
    }
    if cred.cr_version != XUCRED_VERSION {
        return nil
    }
    return cred.cr_uid
}

func listenSocket(path: String, allowedUid: uid_t, state: HelperState) throws -> Int32 {
    if !path.hasPrefix("/") {
        throw HelperFailure(code: "INVALID_SOCKET", message: "socket 路径必须是绝对路径")
    }
    var st = stat()
    if lstat(path, &st) == 0 {
        let type = st.st_mode & S_IFMT
        guard type == S_IFSOCK else {
            throw HelperFailure(code: "SOCKET_PATH_CONFLICT", message: "socket 路径已被非 socket 文件占用：\(path)")
        }
        unlink(path)
    }
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else {
        throw HelperFailure(code: "SOCKET_FAILED", message: "创建 socket 失败：\(String(cString: strerror(errno)))")
    }
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    let pathBytes = Array(path.utf8)
    let maxPath = MemoryLayout.size(ofValue: address.sun_path)
    guard pathBytes.count < maxPath else {
        close(fd)
        throw HelperFailure(code: "INVALID_SOCKET", message: "socket 路径过长")
    }
    withUnsafeMutableBytes(of: &address.sun_path) { raw in
        let dst = raw.bindMemory(to: UInt8.self)
        for (index, byte) in pathBytes.enumerated() {
            dst[index] = byte
        }
        dst[pathBytes.count] = 0
    }
    let bindResult = withUnsafePointer(to: &address) { ptr -> Int32 in
        return ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
            bind(fd, sockPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
        }
    }
    guard bindResult == 0 else {
        let message = String(cString: strerror(errno))
        close(fd)
        throw HelperFailure(code: "SOCKET_BIND_FAILED", message: "绑定 socket 失败：\(message)")
    }
    var gid: gid_t = 0
    if let pw = getpwuid(allowedUid) {
        gid = pw.pointee.pw_gid
    }
    if chown(path, allowedUid, gid) != 0 {
        let message = String(cString: strerror(errno))
        close(fd)
        unlink(path)
        throw HelperFailure(code: "SOCKET_CHOWN_FAILED", message: "设置 socket 属主失败：\(message)")
    }
    if chmod(path, 0o600) != 0 {
        let message = String(cString: strerror(errno))
        close(fd)
        unlink(path)
        throw HelperFailure(code: "SOCKET_CHMOD_FAILED", message: "设置 socket 权限失败：\(message)")
    }
    guard listen(fd, 16) == 0 else {
        let message = String(cString: strerror(errno))
        close(fd)
        unlink(path)
        throw HelperFailure(code: "SOCKET_LISTEN_FAILED", message: "监听 socket 失败：\(message)")
    }
    return fd
}

func runSelfTests() -> Int32 {
    var failures = 0
    func check(_ condition: Bool, _ name: String) {
        if !condition {
            failures += 1
            logLine("SELFTEST FAIL: \(name)")
        }
    }
    func parse(_ json: String) -> Result<ParsedRequest, HelperFailure> {
        return parseRequest(Data(json.utf8))
    }
    func isSuccess(_ result: Result<ParsedRequest, HelperFailure>) -> Bool {
        if case .success = result { return true }
        return false
    }
    func failureCode(_ result: Result<ParsedRequest, HelperFailure>) -> String? {
        if case .failure(let f) = result { return f.code }
        return nil
    }

    if case .success(let req) = parse("{\"id\":\"a1\",\"action\":\"shutdown\"}") {
        check(req.action == .shutdown && req.delaySeconds == nil, "shutdown without delay")
    } else {
        check(false, "shutdown parse should succeed")
    }
    if case .success(let req) = parse("{\"id\":\"a2\",\"action\":\"restart\",\"delaySeconds\":3600}") {
        check(req.delaySeconds == 3600, "restart max delay")
    } else {
        check(false, "restart with delay parse should succeed")
    }
    if case .success(let req) = parse("{\"id\":\"a3\",\"action\":\"shutdown\",\"delaySeconds\":0}") {
        check(req.delaySeconds == 0, "shutdown zero delay")
    } else {
        check(false, "shutdown zero delay parse should succeed")
    }
    check(failureCode(parse("")) == "INVALID_REQUEST", "empty request rejected")
    check(failureCode(parse("{not json")) == "INVALID_REQUEST", "malformed JSON rejected")
    check(failureCode(parse("[]")) == "INVALID_REQUEST", "non-object rejected")
    check(failureCode(parse("{\"id\":\"a\",\"action\":\"rm -rf /\"}")) == "UNSUPPORTED_ACTION", "unknown action rejected")
    check(failureCode(parse("{\"id\":\"a\",\"action\":\"shutdown\",\"command\":\"id\"}")) == "INVALID_REQUEST", "unknown field rejected")
    check(failureCode(parse("{\"action\":\"status\"}")) == "INVALID_REQUEST", "missing id rejected")
    check(failureCode(parse("{\"id\":\"\",\"action\":\"status\"}")) == "INVALID_REQUEST", "empty id rejected")
    check(failureCode(parse("{\"id\":\"a\",\"action\":\"shutdown\",\"delaySeconds\":-1}")) == "INVALID_REQUEST", "negative delay rejected")
    check(failureCode(parse("{\"id\":\"a\",\"action\":\"shutdown\",\"delaySeconds\":3601}")) == "INVALID_REQUEST", "too large delay rejected")
    check(failureCode(parse("{\"id\":\"a\",\"action\":\"shutdown\",\"delaySeconds\":1.5}")) == "INVALID_REQUEST", "fractional delay rejected")
    check(failureCode(parse("{\"id\":\"a\",\"action\":\"shutdown\",\"delaySeconds\":true}")) == "INVALID_REQUEST", "boolean delay rejected")
    check(failureCode(parse("{\"id\":\"a\",\"action\":\"shutdown\",\"delaySeconds\":\"60\"}")) == "INVALID_REQUEST", "string delay rejected")
    check(failureCode(parse("{\"id\":\"a\",\"action\":\"sleep\",\"delaySeconds\":10}")) == "INVALID_REQUEST", "sleep rejects delay")
    check(failureCode(parse("{\"id\":\"a\",\"action\":\"cancel\",\"delaySeconds\":0}")) == "INVALID_REQUEST", "cancel rejects delay")
    check(failureCode(parse("{\"id\":\"a\",\"action\":\"status\",\"delaySeconds\":0}")) == "INVALID_REQUEST", "status rejects delay")
    check(isSuccess(parse("{\"id\":\"a\",\"action\":\"status\"}")), "status accepted")
    check(isSuccess(parse("{\"id\":\"a\",\"action\":\"cancel\"}")), "cancel accepted")
    check(isSuccess(parse("{\"id\":\"a\",\"action\":\"sleep\"}")), "sleep accepted")
    check(failureCode(parse("{\"id\":\"a\",\"action\":\"shutdown\",\"delaySeconds\":606060606060606060606060606060}")) == "INVALID_REQUEST", "overflow delay rejected")
    check(String(data: Data(repeating: 0x20, count: maxRequestBytes + 1), encoding: .utf8) != nil, "size constant sane")
    if let oversized = ("{\"id\":\"a\",\"action\":\"status\",\"pad\":\"" + String(repeating: "x", count: maxRequestBytes) + "\"}").data(using: .utf8) {
        check(failureCode(parseRequest(oversized)) == "INVALID_REQUEST", "oversized request rejected")
    }

    check(commandSpec(for: .shutdown) == CommandSpec(executable: "/sbin/shutdown", arguments: ["-h", "now"]), "shutdown spec")
    check(commandSpec(for: .restart) == CommandSpec(executable: "/sbin/shutdown", arguments: ["-r", "now"]), "restart spec")
    check(commandSpec(for: .sleep) == CommandSpec(executable: "/usr/bin/pmset", arguments: ["sleepnow"]), "sleep spec")
    check(commandSpec(for: .cancel) == nil, "cancel has no command")
    check(commandSpec(for: .status) == nil, "status has no command")

    // 状态机：调度 / 冲突 / 取消 / 状态（dry-run，不执行任何命令）。
    let state = HelperState(allowedUid: getuid(), socketPath: "/tmp/test.sock", dryRun: true)
    let s1 = state.handle(ParsedRequest(id: "s1", action: .shutdown, delaySeconds: 3600))
    if case .success(let result) = s1 {
        check((result["scheduled"] as? String) == "shutdown", "shutdown scheduled")
        check((result["delaySeconds"] as? Int) == 3600, "shutdown delay echoed")
        check(result["pending"] is [String: Any], "pending recorded")
    } else {
        check(false, "shutdown schedule should succeed")
    }
    let conflict = state.handle(ParsedRequest(id: "s2", action: .restart, delaySeconds: 10))
    if case .failure(let failure) = conflict {
        check(failure.code == "ALREADY_PENDING", "second schedule rejected")
    } else {
        check(false, "second schedule should fail while pending")
    }
    let sleepConflict = state.handle(ParsedRequest(id: "s3", action: .sleep, delaySeconds: nil))
    if case .failure(let failure) = sleepConflict {
        check(failure.code == "ALREADY_PENDING", "sleep rejected while pending")
    } else {
        check(false, "sleep should fail while pending")
    }
    let status = state.handle(ParsedRequest(id: "s4", action: .status, delaySeconds: nil))
    if case .success(let result) = status {
        check(result["pending"] is [String: Any], "status reports pending")
        check((result["helperVersion"] as? String) == helperVersion, "status version")
    } else {
        check(false, "status should succeed")
    }
    let cancel = state.handle(ParsedRequest(id: "s5", action: .cancel, delaySeconds: nil))
    if case .success(let result) = cancel {
        check((result["cancelled"] as? Bool) == true, "cancel reports cancelled")
    } else {
        check(false, "cancel should succeed")
    }
    let cancelAgain = state.handle(ParsedRequest(id: "s6", action: .cancel, delaySeconds: nil))
    if case .success(let result) = cancelAgain {
        check((result["cancelled"] as? Bool) == false, "second cancel reports false")
    } else {
        check(false, "second cancel should succeed")
    }
    let statusAfter = state.handle(ParsedRequest(id: "s7", action: .status, delaySeconds: nil))
    if case .success(let result) = statusAfter {
        check(result["pending"] is NSNull, "status pending cleared")
    } else {
        check(false, "status after cancel should succeed")
    }

    // 响应编码基本形态。
    let okData = successResponse(id: "r1", result: ["scheduled": "shutdown"])
    if let obj = try? JSONSerialization.jsonObject(with: okData) as? [String: Any] {
        check((obj["ok"] as? Bool) == true, "success response ok")
        check((obj["id"] as? String) == "r1", "success response id")
    } else {
        check(false, "success response encodes JSON")
    }
    let errData = errorResponse(id: "r2", code: "INVALID_REQUEST", message: "bad")
    if let obj = try? JSONSerialization.jsonObject(with: errData) as? [String: Any],
       let error = obj["error"] as? [String: Any] {
        check((obj["ok"] as? Bool) == false, "error response ok=false")
        check((error["code"] as? String) == "INVALID_REQUEST", "error response code")
    } else {
        check(false, "error response encodes JSON")
    }

    if failures == 0 {
        logLine("self-test passed")
        return 0
    }
    logLine("self-test failed: \(failures) failure(s)")
    return 1
}

func printUsage() {
    let text = """
    usage: kepcup-power-helper --allowed-uid <uid> [--socket <path>] [--dry-run]
           kepcup-power-helper --self-test
    """
    FileHandle.standardError.write(Data(text.utf8))
}

func parseUid(_ raw: String) -> uid_t? {
    guard !raw.isEmpty, raw.allSatisfy({ $0.isNumber }), let value = UInt32(raw) else {
        return nil
    }
    return uid_t(value)
}

let arguments = Array(CommandLine.arguments.dropFirst())
if arguments.contains("--self-test") {
    exit(runSelfTests())
}

var socketPath = defaultSocketPath
var allowedUid: uid_t? = nil
var dryRun = false
var index = 0
while index < arguments.count {
    let arg = arguments[index]
    switch arg {
    case "--socket":
        index += 1
        guard index < arguments.count else {
            printUsage()
            exit(2)
        }
        socketPath = arguments[index]
    case "--allowed-uid":
        index += 1
        guard index < arguments.count, let parsed = parseUid(arguments[index]) else {
            printUsage()
            exit(2)
        }
        allowedUid = parsed
    case "--dry-run":
        dryRun = true
    default:
        logLine("unknown argument: \(arg)")
        printUsage()
        exit(2)
    }
    index += 1
}

guard let uid = allowedUid else {
    printUsage()
    exit(2)
}
if !dryRun && geteuid() != 0 {
    logLine("must run as root (LaunchDaemon)")
    exit(1)
}
signal(SIGPIPE, SIG_IGN)

let state = HelperState(allowedUid: uid, socketPath: socketPath, dryRun: dryRun)
let listenFd: Int32
do {
    listenFd = try listenSocket(path: socketPath, allowedUid: uid, state: state)
} catch let failure as HelperFailure {
    logLine("startup failed [\(failure.code)]: \(failure.message)")
    exit(1)
} catch {
    logLine("startup failed: \(error.localizedDescription)")
    exit(1)
}

func shutdownCleanup() {
    unlink(socketPath)
}

// DispatchSource 必须由全局数组持有，否则循环结束即释放、信号处理器失效。
// 收到 SIGTERM/SIGINT（launchctl bootout / 手工停止）时清理 socket 并退出。
var signalSources: [DispatchSourceSignal] = []
for sig in [SIGTERM, SIGINT] {
    signal(sig, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: sig, queue: .global())
    source.setEventHandler {
        shutdownCleanup()
        exit(0)
    }
    source.resume()
    signalSources.append(source)
}

logLine("listening on \(socketPath) allowedUid=\(uid) dryRun=\(dryRun) version=\(helperVersion)")

while true {
    var clientAddress = sockaddr_un()
    var clientLength = socklen_t(MemoryLayout<sockaddr_un>.size)
    let clientFd = withUnsafeMutablePointer(to: &clientAddress) { ptr -> Int32 in
        return ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
            accept(listenFd, sockPtr, &clientLength)
        }
    }
    if clientFd < 0 {
        if errno == EINTR {
            continue
        }
        logLine("accept failed: \(String(cString: strerror(errno)))")
        continue
    }
    if peerUid(fd: clientFd) != uid {
        logLine("rejected connection from unauthorized peer uid")
        close(clientFd)
        continue
    }
    handleConnection(fd: clientFd, state: state)
    close(clientFd)
}
