import Foundation
import Security

/// Where Housesitter lives, left by the app for `Notice`, which runs without it. In the keychain both share.
enum Told {
    private static var item: [String: Any] { [kSecClass as String: kSecClassGenericPassword, kSecAttrAccessGroup as String: "743GT2AJ24.bot.ouro.housesitter", kSecAttrService as String: "housesitter", kSecAttrAccount as String: "kvm"] }

    static func keep(_ kvms: [URL]) {
        guard kvms != self.kvms else { return }
        SecItemDelete(item as CFDictionary)
        // Readable while the phone is locked, which is when most notifications come.
        SecItemAdd(item.merging([kSecValueData as String: Data(kvms.map(\.absoluteString).joined(separator: "\n").utf8), kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]) { $1 } as CFDictionary, nil)
    }

    /// One to a line, the one you talk to first.
    static var kvms: [URL] {
        var found: CFTypeRef?
        SecItemCopyMatching(item.merging([kSecReturnData as String: true]) { $1 } as CFDictionary, &found)
        return (found as? Data).map { String(decoding: $0, as: UTF8.self).split(separator: "\n").compactMap { URL(string: String($0)) } } ?? []
    }
}
