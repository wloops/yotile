const revocationStorageKey = "yotile-device:manually-revoked";

export function readDeviceRevocation() {
  try {
    return localStorage.getItem(revocationStorageKey) === "1";
  } catch {
    return false;
  }
}

export function writeDeviceRevocation(revoked: boolean) {
  try {
    if (revoked) localStorage.setItem(revocationStorageKey, "1");
    else localStorage.removeItem(revocationStorageKey);
  } catch {
    // The caller's in-memory fence still applies when storage is unavailable.
  }
}
