import Gio from "gi://Gio";
import GLib from "gi://GLib";

// Import storage modules only after redirecting GLib's cached user directories.
export async function writeCredentials(path, account, signature = "first") {
    const { writeJsonFile } = await import("../src/io/files.js");
    const { getCodexCredentials } = await import("../src/codex/auth/auth.js");
    const claims = JSON.stringify({
        sub: "test-user",
        "https://api.openai.com/auth": { chatgpt_account_id: account },
    });
    const payload = GLib.base64_encode(new TextEncoder().encode(claims))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
    await writeJsonFile(path, { tokens: { access_token: `mock.${payload}.${signature}` } });
    return await getCodexCredentials(null, path);
}

export function removeTree(file) {
    if (
        file.query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null) ===
        Gio.FileType.DIRECTORY
    ) {
        const children = file.enumerate_children(
            "standard::name",
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
            null,
        );
        try {
            let child;
            while ((child = children.next_file(null))) {
                removeTree(file.get_child(child.get_name()));
            }
        } finally {
            children.close(null);
        }
    }
    file.delete(null);
}
