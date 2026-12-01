/**
 * Establish the fixture session on the browser context after visiting the site.
 * @param {import('@playwright/test').Page} page
 * @param {string} email
 * @param {string} password
 */
export function signInWithFixturePassword(page, email, password) {
  const origin = new URL(page.url()).origin;
  return page.request.post(`${origin}/api/auth/sign-in/email`, {
    headers: { origin },
    data: { email, password },
  });
}
