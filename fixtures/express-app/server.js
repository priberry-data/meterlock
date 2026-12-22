import express from "express";
import rateLimit from "express-rate-limit";
import { GoogleGenerativeAI } from "@google/generative-ai";

const app = express();
app.use(express.json({ limit: "16kb" }));
app.use(rateLimit({ windowMs: 60_000, limit: 10 }));

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

app.post("/api/caption", async (req, res) => {
  const { description } = req.body;
  const model = genAI.getGenerativeModel({ model: "gemini-2.0-flash", systemInstruction: "Write one short caption." });
  const result = await model.generateContent({
    contents: [{ role: "user", parts: [{ text: String(description).slice(0, 2000) }] }],
    generationConfig: { maxOutputTokens: 120 },
  });
  res.json({ caption: result.response.text() });
});

app.listen(3000);
