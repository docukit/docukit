import { expect, test } from "vitest";
import { assertLocalBaseURL } from "./record-demo.ts";

test.each([
  "http://localhost:4501",
  "http://127.0.0.1:4501",
  "http://[::1]:4501",
  "http://demo.localhost:4501",
])("%s can be recorded", (url) => {
  expect(assertLocalBaseURL(url)).toBe(url);
});

test.each([
  "https://docukit.dev",
  "https://docukit-git-branch.vercel.app",
  "http://192.168.1.20:3000",
  "http://localhost.example.com",
  "file:///etc/passwd",
  "localhost:3000",
])("%s cannot be recorded", (url) => {
  expect(() => assertLocalBaseURL(url)).toThrow(/Refusing to record/);
});
