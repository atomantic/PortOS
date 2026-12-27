import Foundation

func folded(_ value: String) -> String {
  value.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: .current)
    .lowercased()
    .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
    .trimmingCharacters(in: .whitespacesAndNewlines)
}

func digits(_ value: String) -> String {
  value.filter(\.isNumber)
}

func containsPhrase(_ value: String, _ phrase: String) -> Bool {
  let escaped = NSRegularExpression.escapedPattern(for: phrase)
  let pattern = "(^|[^\\p{L}\\p{N}])\(escaped)($|[^\\p{L}\\p{N}])"
  return value.range(of: pattern, options: .regularExpression) != nil
}

// Bidi marks wrap names and numbers on screen; they are not part of an identity.
func textLines(_ values: [String]) -> [String] {
  values.joined(separator: "\n")
    .replacingOccurrences(of: "[\\u200E\\u200F\\u202A-\\u202E\\u2066-\\u2069]", with: "", options: .regularExpression)
    .components(separatedBy: .newlines)
}

// macOS writes "Maybe: <name>" when the name came from the caller, not Contacts.
func saysMaybe(_ values: [String]) -> Bool {
  textLines(values).contains { containsPhrase(folded($0), "maybe") }
}

// Whole address-like pieces. Case is the only folding: a diacritic or width
// variant is a different address.
func addresses(_ line: String) -> [String] {
  line.components(separatedBy: CharacterSet.whitespaces.union(CharacterSet(charactersIn: "<>()[]{}")))
    .map { $0.trimmingCharacters(in: CharacterSet(charactersIn: ".,;:!?\"'")).lowercased() }
}

// Maximal phone-shaped runs. A word holding a letter or "@" is an address or
// other text, so its digits are never read as a phone number.
func phoneRuns(_ line: String) -> [String] {
  folded(line).split(separator: " ")
    .map { $0.contains(where: { $0.isLetter || $0 == "@" }) ? "|" : String($0) }
    .joined(separator: " ")
    .replacingOccurrences(of: "[^\\p{Nd}+(). \\p{Pd}]", with: "\n", options: .regularExpression)
    .components(separatedBy: "\n")
    .map(digits)
}

// The caller is answered only when the whole identity is equal. Substring
// matches would accept a stranger with a similar address or name.
struct IdentityMatcher {
  private(set) var emails: Set<String> = []
  private(set) var phoneNumbers: Set<String> = []
  private(set) var names: Set<String> = []

  init(handle: String, identity: String) {
    for raw in [handle, identity] {
      let value = textLines([raw]).joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
      if value.contains("@") {
        emails.insert(value.lowercased())
      } else if !value.contains(where: \.isLetter) && digits(value).count >= 7 {
        phoneNumbers.insert(digits(value))
      } else if value.count >= 2 && !value.allSatisfy(\.isNumber) {
        names.insert(folded(value))
      }
    }
  }

  var isEmpty: Bool { emails.isEmpty && phoneNumbers.isEmpty && names.isEmpty }

  func matchesHandle(_ values: [String]) -> Bool {
    textLines(values).contains { line in
      // A caller-supplied name can spell out the configured handle.
      !saysMaybe([line])
        && (addresses(line).contains(where: emails.contains) || phoneRuns(line).contains(where: phoneNumbers.contains))
    }
  }

  func matches(_ values: [String]) -> Bool {
    if matchesHandle(values) { return true }
    if saysMaybe(values) { return false }
    return textLines(values).contains { line in
      names.contains(folded(line).replacingOccurrences(of: "^incoming call from ", with: "", options: .regularExpression))
    }
  }
}
