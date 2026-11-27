const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

test.describe('Control de Usuarios - E2E', () => {
  test.afterAll(() => {
    const testDb = path.resolve(__dirname, '..', 'test-database.sqlite');
    if (fs.existsSync(testDb)) {
      try {
        fs.unlinkSync(testDb);
      } catch (_) {}
    }
  });

  test('rechaza credenciales invalidas', async ({ page }) => {
    await page.goto('/');
    await page.fill('#loginEmail', 'noexiste@uteq.edu.mx');
    await page.fill('#loginPassword', 'ClaveMala123');
    await page.click('#loginSubmitBtn');

    await expect(page.locator('#alertBox')).toBeVisible();
    await expect(page.locator('#alertBox')).toContainText(/credenciales invalidas|error/i);
  });

  test('admin puede crear, editar y eliminar usuarios, y limpia login al cerrar sesion', async ({ page }) => {
    const testEmail = `qa_${Date.now()}@uteq.edu.mx`;
    const testName = 'Usuario Prueba QA';
    const updatedName = 'Usuario QA Editado';

    await page.goto('/');
    await page.fill('#loginEmail', 'admin@uteq.edu.mx');
    await page.fill('#loginPassword', 'Admin123*');
    await page.click('#loginSubmitBtn');

    await expect(page.locator('#appSection')).toBeVisible();
    await expect(page.locator('#adminCrudCard')).toBeVisible();

    // Crear usuario
    await page.fill('#userName', testName);
    await page.fill('#userEmail', testEmail);
    await page.selectOption('#userRole', 'viewer');
    await page.fill('#userPassword', 'Clave123*');
    await page.click('#saveUserBtn');

    await expect(page.locator('#alertBox')).toContainText(/creado correctamente/i);
    const row = page.locator('tbody tr', { hasText: testEmail });
    await expect(row).toBeVisible();
    await expect(row).toContainText(testName);

    // Editar usuario
    await row.locator('button', { hasText: 'Editar' }).click();
    await page.fill('#userName', updatedName);
    await page.selectOption('#userRole', 'admin');
    await page.click('#saveUserBtn');

    await expect(page.locator('#alertBox')).toContainText(/actualizado correctamente/i);
    const updatedRow = page.locator('tbody tr', { hasText: testEmail });
    await expect(updatedRow).toContainText(updatedName);
    await expect(updatedRow).toContainText('admin');

    // Eliminar usuario
    await updatedRow.locator('button', { hasText: 'Eliminar' }).click();
    await expect(page.locator('#alertBox')).toContainText(/eliminado/i);
    await expect(page.locator('tbody tr', { hasText: testEmail })).toHaveCount(0);

    // Cerrar sesion y validar que el formulario quede vacio
    await page.click('#logoutBtn');
    await expect(page.locator('#loginSection')).toBeVisible();
    await expect(page.locator('#loginEmail')).toHaveValue('');
    await expect(page.locator('#loginPassword')).toHaveValue('');
  });

  test('viewer solo puede consultar y no puede modificar ni eliminar', async ({ page }) => {
    await page.goto('/');
    await page.fill('#loginEmail', 'visor@uteq.edu.mx');
    await page.fill('#loginPassword', 'Visor123*');
    await page.click('#loginSubmitBtn');

    await expect(page.locator('#appSection')).toBeVisible();
    await expect(page.locator('#adminCrudCard')).toBeHidden();
    await expect(page.locator('#usersTableBody tr').first()).toBeVisible();
    await expect(page.locator('button', { hasText: 'Editar' })).toHaveCount(0);
    await expect(page.locator('button', { hasText: 'Eliminar' })).toHaveCount(0);

    // Verificar bloqueo directo en API (403)
    const forbiddenStatus = await page.evaluate(async () => {
      const res = await fetch('/api/users', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${authToken}`
        },
        body: JSON.stringify({
          name: 'Intento No Autorizado',
          email: 'bloqueado@uteq.edu.mx',
          password: 'Password123*',
          role: 'viewer'
        })
      });
      return res.status;
    });

    expect(forbiddenStatus).toBe(403);
  });
});