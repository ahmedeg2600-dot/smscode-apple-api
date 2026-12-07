import express from "express";

const app = express();
app.use(express.json({ limit: "32kb" }));

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    service: "smscode-apple-api",
    providers: ["smscode", "hero-sms"],
    stage: "bootstrap"
  });
});

app.get("/", (_req, res) => {
  res.json({ ok: true, message: "SMS provider API is running" });
});

if (process.env.NODE_ENV !== "production") {
  const port = Number(process.env.PORT || 3000);
  app.listen(port, "127.0.0.1", () => {
    console.log(`API listening on http://127.0.0.1:${port}`);
  });
}

export default app;
