export async function syncUsers(
  db: { query: (sql: string) => Promise<unknown> },
  users: Array<{ id: string; role: string }>,
  evalExpr: string
) {
  users.forEach(async (user) => {
    await db.query(`SELECT * FROM sessions WHERE user_id = ${user.id}`);
  });

  if (users.length == 0) {
    return null;
  }

  // Intentionally suppressed example:
  // reviewbot-ignore-next-line bug/loose-equality -- demo suppression
  if (users.length == 1) {
    return eval(evalExpr);
  }

  try {
    return users;
  } catch (err) {
  }
}
