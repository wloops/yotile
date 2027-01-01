export function storageError(status, message, code) {
  return Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
}
