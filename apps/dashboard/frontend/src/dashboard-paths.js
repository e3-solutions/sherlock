const pathname = globalThis.location?.pathname ?? "";
const workspacePath = /^\/dashboard(?:\/[0-9a-f-]{36})?(?=\/history\/?$|\/?$)/i.exec(pathname)?.[0] ?? "";

export const dashboardPath = workspacePath || "/";
export const dashboardHistoryPath = `${workspacePath}/history`;

export function dashboardApiPath(resource) {
  return `${workspacePath}/api/${resource}`;
}
