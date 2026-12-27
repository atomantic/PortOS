import AppKit
import ApplicationServices
import Foundation

enum State: String, Encodable { case idle, dialing, connected, ended, unknown }

struct Result: Encodable {
  let ok: Bool
  let command: String
  let state: State
  let authorized: Bool
  let action: String
  let message: String
  let errorCode: String?

  enum CodingKeys: String, CodingKey {
    case ok, command, state, authorized, action, message, errorCode
  }

  func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(ok, forKey: .ok)
    try container.encode(command, forKey: .command)
    try container.encode(state, forKey: .state)
    try container.encode(authorized, forKey: .authorized)
    try container.encode(action, forKey: .action)
    try container.encode(message, forKey: .message)
    if let errorCode {
      try container.encode(errorCode, forKey: .errorCode)
    } else {
      try container.encodeNil(forKey: .errorCode)
    }
  }
}

struct Target: Decodable {
  let handle: String
  let identity: String
}

func emit(_ result: Result, exit: Int32 = 0) -> Never {
  let data = try! JSONEncoder().encode(result)
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data("\n".utf8))
  Foundation.exit(exit)
}

// Sending AXPress does not prove that the requested state was reached.
// Preserve a confirmation timeout instead of inventing a successful state.
func completeAction(command: String, confirmedState: State?, action: String, message: String) -> Never {
  guard let state = confirmedState else {
    emit(Result(ok: false, command: command, state: .unknown, authorized: true, action: action, message: "FaceTime action was sent, but its resulting state could not be confirmed", errorCode: "state-unconfirmed"), exit: 1)
  }
  emit(Result(ok: true, command: command, state: state, authorized: true, action: action, message: message, errorCode: nil))
}

// AX trees are process-owned and can change between any two reads. Keep a
// bounded, value-only snapshot so classification never follows a stale element
// except for the final, semantically verified AXPress.
struct Node {
  let element: AXUIElement
  let parent: Int?
  let role: String
  let subrole: String?
  let text: [String]
  let actions: Set<String>
}

struct Snapshot {
  let nodes: [Node]
  let truncated: Bool
}

let semanticAttributes: [CFString] = [
  kAXTitleAttribute as CFString,
  kAXDescriptionAttribute as CFString,
  kAXHelpAttribute as CFString,
  kAXValueAttribute as CFString,
  kAXRoleDescriptionAttribute as CFString,
  kAXIdentifierAttribute as CFString,
]

enum SnapshotReadError: Error { case unavailable }

func attribute(_ element: AXUIElement, _ name: CFString) throws -> CFTypeRef? {
  var value: CFTypeRef?
  switch AXUIElementCopyAttributeValue(element, name, &value) {
  case .success:
    guard let value else { throw SnapshotReadError.unavailable }
    return value
  case .attributeUnsupported, .noValue:
    return nil
  default:
    // A vanished element or failed IPC is not an absent attribute. Treating
    // either as empty can falsely confirm that an active call disconnected.
    throw SnapshotReadError.unavailable
  }
}

func stringAttribute(_ element: AXUIElement, _ name: CFString) throws -> String? {
  try attribute(element, name) as? String
}

func childElements(_ element: AXUIElement) throws -> [AXUIElement] {
  guard let value = try attribute(element, kAXChildrenAttribute as CFString) else { return [] }
  // Swift's conditional array cast does not check CoreFoundation element
  // identities. Prove each CF type before accepting the typed collection.
  guard CFGetTypeID(value) == CFArrayGetTypeID(),
        let values = value as? [CFTypeRef],
        values.allSatisfy({ CFGetTypeID($0) == AXUIElementGetTypeID() }),
        let children = value as? [AXUIElement] else { throw SnapshotReadError.unavailable }
  return children
}

func actionNames(_ element: AXUIElement) throws -> Set<String> {
  var names: CFArray?
  guard AXUIElementCopyActionNames(element, &names) == .success,
        let values = names as? [String] else { throw SnapshotReadError.unavailable }
  return Set(values)
}

func snapshot(_ application: NSRunningApplication) -> Snapshot? {
  let root = AXUIElementCreateApplication(application.processIdentifier)
  var rootAttributes: CFArray?
  guard AXUIElementCopyAttributeNames(root, &rootAttributes) == .success else { return nil }
  var pending: [(AXUIElement, Int?)] = [(root, nil)]
  var nodes: [Node] = []
  var cursor = 0
  let maximumNodes = 2_000

  do {
    while cursor < pending.count && nodes.count < maximumNodes {
      let (element, parent) = pending[cursor]
      cursor += 1
      let index = nodes.count
      let values = try semanticAttributes.compactMap { try stringAttribute(element, $0) }
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        .filter { !$0.isEmpty }
      guard let role = try stringAttribute(element, kAXRoleAttribute as CFString), !role.isEmpty else { return nil }
      let interactiveRoles = [kAXButtonRole as String, kAXMenuButtonRole as String, "AXLink"]
      let subrole = try stringAttribute(element, kAXSubroleAttribute as CFString)
      nodes.append(Node(
        element: element,
        parent: parent,
        role: role,
        subrole: subrole,
        text: values,
        actions: interactiveRoles.contains(role) ? try actionNames(element) : []
      ))
      pending.append(contentsOf: try childElements(element).map { ($0, index) })
    }
  } catch {
    return nil
  }
  return Snapshot(nodes: nodes, truncated: cursor < pending.count)
}

let faceTimeBundle = "com.apple.FaceTime"

func faceTimeApplications() -> [NSRunningApplication] {
  NSRunningApplication.runningApplications(withBundleIdentifier: faceTimeBundle)
}

func notificationApplications() -> [NSRunningApplication] {
  let running = NSWorkspace.shared.runningApplications
  let notificationCenter = running.filter { application in
    application.bundleIdentifier == "com.apple.notificationcenterui"
      || application.localizedName == "NotificationCenter"
      || application.executableURL?.lastPathComponent == "NotificationCenter"
  }
  if !notificationCenter.isEmpty { return notificationCenter }
  return running.filter { $0.bundleIdentifier == "com.apple.controlcenter" }
}

func containsAny(_ values: [String], _ words: [String]) -> Bool {
  let joined = folded(values.joined(separator: " "))
  return words.contains { containsPhrase(joined, $0) }
}

func ancestors(_ index: Int, nodes: [Node], limit: Int = 5) -> Set<Int> {
  var result: Set<Int> = [index]
  var current = nodes[index].parent
  var remaining = limit
  while let candidate = current, remaining > 0 {
    if nodes[candidate].role == (kAXApplicationRole as String) { break }
    result.insert(candidate)
    current = nodes[candidate].parent
    remaining -= 1
  }
  return result
}

func semanticallyRelated(_ first: Int, _ second: Int, nodes: [Node]) -> Bool {
  let common = ancestors(first, nodes: nodes).intersection(ancestors(second, nodes: nodes))
  return common.contains { index in
    ![kAXApplicationRole as String, kAXWindowRole as String, kAXScrollAreaRole as String]
      .contains(nodes[index].role)
  }
}

// The subroles Notification Center gives one notification and a collapsed pile
// of them. Stacked notifications share ancestors, so a shared ancestor alone
// cannot prove that a caller's name and an Answer button belong together.
let bannerSubroles: Set = ["AXNotificationCenterBanner", "AXNotificationCenterAlert"]
let stackSubroles: Set = ["AXNotificationCenterBannerStack", "AXNotificationCenterAlertStack"]

func banner(_ index: Int, nodes: [Node]) -> Int? {
  var current: Int? = index
  while let candidate = current {
    let subrole = nodes[candidate].subrole ?? ""
    if bannerSubroles.contains(subrole) { return candidate }
    if stackSubroles.contains(subrole) { return nil }
    current = nodes[candidate].parent
  }
  return nil
}

// Fails closed: with no banner boundary, two nodes are unrelated.
func sameBanner(_ first: Int, _ second: Int, nodes: [Node]) -> Bool {
  guard let bound = banner(first, nodes: nodes) else { return false }
  return banner(second, nodes: nodes) == bound
}

typealias Relation = (Int, Int, [Node]) -> Bool

func pressable(_ node: Node) -> Bool {
  node.actions.contains(kAXPressAction as String)
}

let answerWords = ["answer", "accept", "answerbutton", "acceptbutton"]
let hangupWords = ["hang up", "hangup", "end call", "end", "hangupbutton", "endcallbutton"]
let dialingWords = ["calling", "dialing", "ringing", "connecting", "cancel call", "cancel", "cancelbutton"]
let connectedWords = ["connected", "mute", "microphone", "add people", "shareplay"]
let endedWords = ["call ended", "ended"]

// A name counts only when nothing on the same notification says "Maybe".
func identityNodes(nodes: [Node], matcher: IdentityMatcher, related: Relation) -> [Int] {
  nodes.indices.filter { index in
    let text = nodes[index].text
    return matcher.matchesHandle(text) || (matcher.matches(text)
      && !saysMaybe(nodes.indices.filter { related($0, index, nodes) }.flatMap { nodes[$0].text }))
  }
}

func matchingControls(nodes: [Node], matcher: IdentityMatcher, words: [String], related: Relation) -> [Node] {
  let identityIndices = identityNodes(nodes: nodes, matcher: matcher, related: related)
  return nodes.enumerated().compactMap { (index, node) -> Node? in
    guard pressable(node), containsAny(node.text, words),
          identityIndices.contains(where: { related(index, $0, nodes) }) else { return nil }
    return node
  }
}

func identitySurfaceTexts(nodes: [Node], matcher: IdentityMatcher) -> [[String]] {
  return identityNodes(nodes: nodes, matcher: matcher, related: semanticallyRelated).map { identityIndex in
    nodes.indices.filter { semanticallyRelated($0, identityIndex, nodes: nodes) }
      .flatMap { nodes[$0].text }
  }
}

func classifyFaceTime(nodes: [Node], matcher: IdentityMatcher) -> State {
  let surfaces = identitySurfaceTexts(nodes: nodes, matcher: matcher)
  guard !surfaces.isEmpty else { return .idle }
  let states = surfaces.map { surfaceText -> State in
    if containsAny(surfaceText, dialingWords) { return .dialing }
    if containsAny(surfaceText, connectedWords) { return .connected }
    if containsAny(surfaceText, endedWords) { return .ended }
    return .idle
  }
  if states.contains(.connected) { return .connected }
  if states.contains(.dialing) { return .dialing }
  if !matchingControls(nodes: nodes, matcher: matcher, words: hangupWords, related: semanticallyRelated).isEmpty { return .connected }
  if states.contains(.ended) { return .ended }
  // The configured identity can appear in recents while FaceTime is idle.
  // Identity text alone is not call-state evidence.
  return .idle
}

func faceTimeState(matcher: IdentityMatcher) -> State {
  let states = faceTimeApplications().map { application -> State in
    guard let result = snapshot(application), !result.truncated else { return .unknown }
    return classifyFaceTime(nodes: result.nodes, matcher: matcher)
  }
  if states.contains(.connected) { return .connected }
  if states.contains(.dialing) { return .dialing }
  if states.contains(.ended) { return .ended }
  if states.contains(.unknown) { return .unknown }
  return .idle
}

func incomingAnswerControls(matcher: IdentityMatcher) -> (controls: [Node], incomplete: Bool) {
  var controls: [Node] = []
  var incomplete = false
  for application in notificationApplications() {
    guard let result = snapshot(application), !result.truncated else {
      incomplete = true
      continue
    }
    controls.append(contentsOf: matchingControls(nodes: result.nodes, matcher: matcher, words: answerWords, related: sameBanner))
  }
  return (controls, incomplete)
}

func probe(matcher: IdentityMatcher) -> State {
  // A matching incoming notification takes precedence over FaceTime's generic
  // idle window. An unmatched notification is intentionally indistinguishable
  // from no notification: do not surface its text, state, or existence.
  let incoming = incomingAnswerControls(matcher: matcher)
  if incoming.controls.count == 1 { return .dialing }
  let state = faceTimeState(matcher: matcher)
  if incoming.controls.count > 1 { return .unknown }
  if state != .idle { return state }
  if incoming.incomplete { return .unknown }
  return state
}

func waitForState(_ expected: Set<State>, matcher: IdentityMatcher, timeout: TimeInterval) -> State? {
  let deadline = Date().addingTimeInterval(timeout)
  while Date() < deadline {
    let state = faceTimeState(matcher: matcher)
    if expected.contains(state) { return state }
    RunLoop.current.run(until: min(deadline, Date().addingTimeInterval(0.3)))
  }
  return nil
}

func ambiguous(_ command: String, state: State = .unknown) -> Never {
  // Never include text read from an AX surface here. In particular, a caller
  // that does not match the configured identity must leave no observable name.
  emit(Result(ok: false, command: command, state: state, authorized: true, action: "none", message: "No single matching FaceTime control was found", errorCode: "ambiguous-surface"), exit: 1)
}

let arguments = CommandLine.arguments
let command = arguments.dropFirst().first ?? "unknown"
let supportedCommand = ["probe", "call", "answer", "hangup"].contains(command)
guard arguments.count == 2, supportedCommand,
      let input = try? FileHandle.standardInput.readToEnd(),
      let target = try? JSONDecoder().decode(Target.self, from: input) else {
  emit(Result(ok: false, command: supportedCommand ? command : "unknown", state: .unknown, authorized: false, action: "none", message: "Expected a FaceTime command and a JSON target on standard input", errorCode: "invalid-arguments"), exit: 2)
}

guard AXIsProcessTrusted() else {
  emit(Result(ok: false, command: command, state: .unknown, authorized: false, action: "none", message: "Accessibility permission is required", errorCode: "accessibility-denied"), exit: 1)
}

let matcher = IdentityMatcher(handle: target.handle, identity: target.identity)
guard !matcher.isEmpty else {
  emit(Result(ok: false, command: command, state: .unknown, authorized: true, action: "none", message: "Configured FaceTime identity is invalid", errorCode: "invalid-identity"), exit: 2)
}

if command == "probe" {
  emit(Result(ok: true, command: command, state: probe(matcher: matcher), authorized: true, action: "probe", message: "FaceTime state inspected", errorCode: nil))
}

if command == "call" {
  guard let escaped = target.handle.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed),
        let url = URL(string: "facetime-audio://\(escaped)"),
        NSWorkspace.shared.open(url) else {
    emit(Result(ok: false, command: command, state: .unknown, authorized: true, action: "none", message: "Invalid FaceTime handle", errorCode: "invalid-handle"), exit: 2)
  }
  guard let state = waitForState([.dialing, .connected], matcher: matcher, timeout: 5) else {
    ambiguous(command, state: .dialing)
  }
  emit(Result(ok: true, command: command, state: state, authorized: true, action: "open-url", message: "FaceTime call started", errorCode: nil))
}

if command == "answer" {
  let incoming = incomingAnswerControls(matcher: matcher)
  guard !incoming.incomplete, incoming.controls.count == 1 else {
    ambiguous(command, state: incoming.controls.isEmpty ? .idle : .dialing)
  }
  guard AXUIElementPerformAction(incoming.controls[0].element, kAXPressAction as CFString) == .success else {
    emit(Result(ok: false, command: command, state: .dialing, authorized: true, action: "none", message: "The matching answer control could not be pressed", errorCode: "action-failed"), exit: 1)
  }
  let state = waitForState([.connected], matcher: matcher, timeout: 5)
  completeAction(command: command, confirmedState: state, action: "press-notification-action", message: "Answered the incoming call")
}

let applications = faceTimeApplications()
let controls = applications.flatMap { application -> [Node] in
  guard let result = snapshot(application), !result.truncated else { return [] }
  return matchingControls(nodes: result.nodes, matcher: matcher, words: hangupWords, related: semanticallyRelated)
}
guard controls.count == 1 else { ambiguous(command, state: faceTimeState(matcher: matcher)) }
guard AXUIElementPerformAction(controls[0].element, kAXPressAction as CFString) == .success else {
  emit(Result(ok: false, command: command, state: .connected, authorized: true, action: "none", message: "The matching hang-up control could not be pressed", errorCode: "action-failed"), exit: 1)
}
let ended = waitForState([.ended, .idle], matcher: matcher, timeout: 5)
completeAction(command: command, confirmedState: ended, action: "press-call-action", message: "FaceTime call ended")
