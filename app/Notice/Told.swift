import Foundation
import Security

/// Where Housesitter lives, left by the app for `Notice`, which runs without it. In the keychain both share.
enum Told {
    private static var item: [String: Any] { [kSecClass as String: kSecClassGenericPassword, kSecAttrAccessGroup as String: "743GT2AJ24.bot.ouro.housesitter", kSecAttrService as String: "housesitter", kSecAttrAccount as String: "kvm"] }

    static func keep(_ kvm: URL) {
        guard kvm != self.kvm else { return }
        SecItemDelete(item as CFDictionary)
        // Readable while the phone is locked, which is when most notifications come.
        SecItemAdd(item.merging([kSecValueData as String: Data(kvm.absoluteString.utf8), kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]) { $1 } as CFDictionary, nil)
    }

    static var kvm: URL? {
        var found: CFTypeRef?
        SecItemCopyMatching(item.merging([kSecReturnData as String: true]) { $1 } as CFDictionary, &found)
        return (found as? Data).flatMap { URL(string: String(decoding: $0, as: UTF8.self)) }
    }
}
