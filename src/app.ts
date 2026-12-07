import cors from "cors";
import express from "express";
import helmet from "helmet";
import morgan from "morgan";
import { env as config } from "@core/config/env.config";
import {
  errorMiddleware,
  notFoundMiddleware,
} from "@core/middlewares/error.middleware";
import { setupSwagger } from "@core/swagger/setup";
import { languageMiddleware } from "@core/i18n";
import apiRouter from "@modules/api.router";

export const createApp = () => {
  const app = express();

  // Muelle sube manuales y cotizaciones en base64 (hasta 20 MB por archivo).
  // Su parser va ANTES del global de 1 MB; body-parser marca el cuerpo y el
  // global lo omite, así que solo Muelle acepta cuerpos grandes.
  app.use("/api/v1/muelle", express.json({ limit: "30mb" }));

  app.use([
    cors({
      origin: config.WEB_ORIGIN,
      methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
    }),
    express.json({ limit: "1mb" }),
    helmet({
      crossOriginResourcePolicy: false,
      contentSecurityPolicy: false,
    }),
    morgan(config.NODE_ENV === "development" ? "dev" : "combined"),
  ]);

  setupSwagger(app);

  // Idioma de la respuesta: Accept-Language → sys_config LANGUAGE → es.
  app.use("/api/v1", languageMiddleware, apiRouter);

  app.get("/", (_req, res) => {
    res.json({
      name: "ptnv-api",
      version: "1.0.0",
      docs: "/docs",
    });
  });

  app.use(notFoundMiddleware);
  app.use(errorMiddleware);

  return app;
};