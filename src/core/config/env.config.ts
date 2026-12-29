import dotenv from "dotenv";
import path from "path";

dotenv.config({ path: path.resolve(process.cwd(), ".env") });

const required = ["DATABASE_URL", "PORT", "JWT_SECRET"];

for (const key of required) {
  if (!process.env[key]) {
    throw new Error(`Missing required env var: ${key}`);
  }
}

export const env = {
  NODE_ENV: process.env.NODE_ENV ?? "development",
  PORT: parseInt(process.env.PORT ?? "4001", 10),
  DATABASE_URL: process.env.DATABASE_URL!,
  WEB_ORIGIN: process.env.WEB_ORIGIN ?? "*",
  JWT_SECRET: process.env.JWT_SECRET!,
  JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN ?? "7d",
  /** Vida del refresh token (endurecimiento). */
  JWT_REFRESH_EXPIRES_IN: process.env.JWT_REFRESH_EXPIRES_IN ?? "30d",
  INITIAL_ADMIN_USERNAME: process.env.INITIAL_ADMIN_USERNAME ?? "admin",
  INITIAL_ADMIN_PASSWORD: process.env.INITIAL_ADMIN_PASSWORD ?? "admin123",
  ABLY_API_KEY: process.env.ABLY_API_KEY!,
  AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID,
  AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
  AWS_BUCKET_NAME: process.env.AWS_BUCKET_NAME,
  AWS_REGION: process.env.AWS_REGION ?? "us-east-2",
  RESEND_API_KEY: process.env.RESEND_API_KEY,
  RESEND_FROM_EMAIL: process.env.RESEND_FROM_EMAIL,
  NOTIFICATION_EMAILS: process.env.NOTIFICATION_EMAILS ?? "",
  UPLOAD_MAX_BYTES: parseInt(process.env.UPLOAD_MAX_BYTES ?? "52428800", 10),
  // Máximo de adjunto que se incluye en los correos de "documento cargado"
  // (Resend limita a 40MB post-base64 por email). Archivos más grandes se
  // envían solo con el enlace en el cuerpo.
  EMAIL_ATTACH_MAX_BYTES: parseInt(process.env.EMAIL_ATTACH_MAX_BYTES ?? "20971520", 10),

  // Cola desatendida de correo (email_logs + worker en background). Intervalo
  // de poll, tamaño de batch por tick, envíos concurrentes por ciclo, intentos
  // máximos por correo y base de backoff exponencial (tope 15 min).
  EMAIL_QUEUE_POLL_MS: parseInt(process.env.EMAIL_QUEUE_POLL_MS ?? "2000", 10),
  EMAIL_QUEUE_BATCH_SIZE: parseInt(process.env.EMAIL_QUEUE_BATCH_SIZE ?? "10", 10),
  EMAIL_QUEUE_CONCURRENCY: parseInt(process.env.EMAIL_QUEUE_CONCURRENCY ?? "5", 10),
  EMAIL_QUEUE_MAX_ATTEMPTS: parseInt(process.env.EMAIL_QUEUE_MAX_ATTEMPTS ?? "5", 10),
  EMAIL_QUEUE_RETRY_BASE_MS: parseInt(process.env.EMAIL_QUEUE_RETRY_BASE_MS ?? "1000", 10),
  // Separación mínima entre envíos vía Resend (límite por defecto 2 req/s → 550 ms).
  EMAIL_QUEUE_MIN_INTERVAL_MS: parseInt(process.env.EMAIL_QUEUE_MIN_INTERVAL_MS ?? "550", 10),

  // SMTP (nodemailer). Si no se configuran, el mail entra en dry-run.
  SMTP_HOST: process.env.SMTP_HOST,
  SMTP_PORT: process.env.SMTP_PORT ? parseInt(process.env.SMTP_PORT, 10) : undefined,
  SMTP_USER: process.env.SMTP_USER,
  SMTP_PASS: process.env.SMTP_PASS,
  SMTP_SECURE: process.env.SMTP_SECURE === "true",
  SMTP_CONNECTION_TIMEOUT: process.env.SMTP_CONNECTION_TIMEOUT
    ? parseInt(process.env.SMTP_CONNECTION_TIMEOUT, 10)
    : undefined,
  SMTP_FROM: process.env.SMTP_FROM,
  EMAIL_DRY_RUN:
    process.env.EMAIL_DRY_RUN === "true" ||
    (process.env.NODE_ENV !== "production" &&
      !process.env.SMTP_HOST &&
      !process.env.RESEND_API_KEY),

  // Relojes checadores Hikvision (ISAPI, SOLO LECTURA). Los relojes se dan de
  // alta desde la web; el usuario y la contraseña son los mismos para todos.
  // Sin usuario no se sincroniza: las checadas siguen consultables.
  //
  // `CHECADOR_USER`/`CHECADOR_PASS` es el nombre VIEJO, y así lo pasan los
  // `docker-compose` ya instalados (el del cliente, por ejemplo). Se acepta como
  // sinónimo para que una instalación con ese nombre no se quede sin relojes:
  // el nombre nuevo manda si están los dos.
  TIME_CLOCK_USER: process.env.TIME_CLOCK_USER ?? process.env.CHECADOR_USER ?? "",
  TIME_CLOCK_PASS: process.env.TIME_CLOCK_PASS ?? process.env.CHECADOR_PASS ?? "",
  TIME_CLOCK_SYNC_INTERVAL_MS: parseInt(process.env.TIME_CLOCK_SYNC_INTERVAL_MS ?? "300000", 10),

  // Purga de historial de Blancos (60 días): al arrancar y cada 24 h. "false" la desactiva.
  HISTORY_RETENTION_ENABLED: process.env.HISTORY_RETENTION_ENABLED !== "false",

  // Respaldos automáticos (pg_dump). El programador solo corre en producción con
  // BACKUP_DIR; "false" en BACKUP_ENABLED lo apaga (el respaldo previo a migrar
  // del arranque no depende de esto). Hora local (TZ) del respaldo diario y
  // días de retención de los diarios (los 10 `pre-migrate` más recientes se conservan siempre).
  BACKUP_DIR: process.env.BACKUP_DIR || undefined,
  BACKUP_ENABLED: process.env.BACKUP_ENABLED !== "false",
  BACKUP_HOUR: (() => {
    const hour = parseInt(process.env.BACKUP_HOUR ?? "3", 10);
    return Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : 3;
  })(),
  BACKUP_KEEP_DAYS: parseInt(process.env.BACKUP_KEEP_DAYS ?? "14", 10),

  // Licencia / modo prueba por falta de pago. El servidor del hotel consulta a la
  // Central (AxzyCentral) con su código de dispositivo; si la Central responde
  // SUSPENDED (o el código fue revocado), la web muestra una marca de agua
  // "versión de prueba". Nada se bloquea. `LICENSE_DEVICE_CODE` vacío = apagado
  // (siempre con licencia). Fail-open: si la Central no responde, se conserva el
  // último estado conocido y nunca se marca modo prueba por una caída de red.
  LICENSE_API_URL:
    process.env.LICENSE_API_URL || "https://axzycentralapi-production.up.railway.app/api/v1",
  LICENSE_DEVICE_CODE: process.env.LICENSE_DEVICE_CODE || "",
  LICENSE_POLL_MS: parseInt(process.env.LICENSE_POLL_MS ?? "3600000", 10),
};
