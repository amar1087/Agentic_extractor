// e2e/users.spec.ts
// PURPOSE: Managing users from the Users screen as an admin.

import { expect, test } from "@playwright/test";
import { nav, signIn } from "./helpers.js";

test("an admin adds a user, changes their role and removes them", async ({ page }) => {
  const email = `new-${Date.now()}@e2e.test`;
  await signIn(page, "admin");
  await nav(page, "Users").click();

  const form = page.locator("form", { has: page.getByRole("button", { name: "Add user" }) });
  await form.getByLabel("Name").fill("Nina New");
  await form.getByLabel("Email").fill(email);
  await form.getByLabel("Role").selectOption("viewer");
  await form.getByLabel("Password").fill("nina-password-123");
  await form.getByRole("button", { name: "Add user" }).click();
  await expect(page.getByText(`${email} can now sign in`)).toBeVisible();

  await page.getByLabel(`Role for ${email}`).selectOption("reviewer");
  await expect(page.getByText(`${email} is now reviewer`)).toBeVisible();

  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: `Remove ${email}` }).click();
  await expect(page.getByText(`${email} removed`)).toBeVisible();
});

test("admins can't change their own role or remove themselves", async ({ page }) => {
  await signIn(page, "admin");
  await nav(page, "Users").click();
  const me = page.getByRole("row", { name: /admin@e2e\.test/ });
  await expect(me).toContainText("you");
  await expect(page.getByLabel("Role for admin@e2e.test")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Remove admin@e2e.test" })).toHaveCount(0);
  await expect(page.getByLabel("Role for viewer@e2e.test")).toBeVisible();
});
