// e2e/auth.spec.ts
// PURPOSE: Sign-in, sign-out and session handling in the real dashboard.

import { expect, test } from "@playwright/test";
import { USERS } from "./env.js";
import { signIn } from "./helpers.js";

test("shows an error for a wrong password", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Email").fill(USERS.admin.email);
  await page.getByLabel("Password").fill("wrong-password");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("Invalid email or password")).toBeVisible();
});

test("signs in, stays signed in on reload, and signs out", async ({ page }) => {
  await signIn(page, "admin");
  await expect(page.getByText(`E2E Books Ltd · admin`)).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
});
