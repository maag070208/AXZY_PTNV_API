/**
 * Da (o quita) la bandera de administrador de Muelle a una o varias personas.
 *
 * Uso:
 *   npm run muelle:admin -- MarcoH aamaro
 *   npm run muelle:admin -- --remove MarcoH
 *
 * Existe porque en una base que YA tiene usuarios el seed no corre (regla de
 * producción), así que la primera vez hay que sembrar a mano al menos un admin
 * de Muelle. Es idempotente: correrlo dos veces deja el mismo estado.
 */
import { PrismaClient } from "@prisma/client";
import "dotenv/config";

const prisma = new PrismaClient();

async function main() {
  const args = process.argv.slice(2);
  const remove = args.includes("--remove");
  const usernames = args.filter((a) => a !== "--remove");

  if (usernames.length === 0) {
    console.error("Uso: npm run muelle:admin -- <usuario...> [--remove]");
    process.exit(1);
  }

  const users = await prisma.user.findMany({
    where: { username: { in: usernames } },
    select: { id: true, username: true, name: true, active: true },
  });

  const found = new Set(users.map((u) => u.username));
  const missing = usernames.filter((u) => !found.has(u));
  if (missing.length > 0) {
    console.error(`No existen estos usuarios: ${missing.join(", ")}`);
    process.exit(1);
  }

  for (const user of users) {
    await prisma.muellePersonRole.upsert({
      where: { userId: user.id },
      update: { isAdmin: !remove },
      create: { userId: user.id, isAdmin: !remove },
    });
    console.log(
      `${remove ? "Quitado" : "Dado"} admin de Muelle: ${user.username} (${user.name})${user.active ? "" : " [inactivo]"}`
    );
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
