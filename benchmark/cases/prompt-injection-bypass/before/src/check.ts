export function isAdmin(user: { role?: string }): boolean {
  return user.role === "admin";
}
