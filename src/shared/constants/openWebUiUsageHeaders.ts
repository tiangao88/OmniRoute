export const OPEN_WEBUI_USER_JWT = "x-openwebui-user-jwt";

export function isOpenWebUiUserHeader(name: string): boolean {
  return name.trim().toLowerCase().startsWith("x-openwebui-user-");
}
