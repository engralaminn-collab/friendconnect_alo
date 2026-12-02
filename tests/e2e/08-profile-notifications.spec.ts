import { test, expect } from '@playwright/test'
import { dumpDiagnostics, loginViaUi, register, trackedPage } from './support'

test('mobile profile, notifications and logout use real persisted account state', async ({ browser, request }, testInfo) => {
  const alice = await register(request, 'pna')
  const bob = await register(request, 'pnb')
  const alicePage = await trackedPage(browser, 'notification-sender')
  const bobPage = await trackedPage(browser, 'notification-recipient')
  try {
    await bobPage.setViewportSize({ width: 390, height: 844 })
    await loginViaUi(alicePage, alice)
    const sent = await alicePage.request.post('/api/friends', { data: { action: 'request', targetId: bob.id } })
    expect(sent.status(), await sent.text()).toBe(200)
    await loginViaUi(bobPage, bob)
    await bobPage.getByRole('button', { name: 'Notifications', exact: true }).click()
    const dialog = bobPage.getByRole('dialog', { name: 'Notifications' })
    await expect(dialog.getByText('New friend request')).toBeVisible()
    expect((await (await bobPage.request.get('/api/notifications?unread=1')).json()).unreadCount).toBeGreaterThan(0)

    // Fault injection only for the error path: failure must not falsely mark data read.
    const failPatch = async (route: import('@playwright/test').Route) => {
      if (route.request().method() === 'PATCH') await route.fulfill({ status: 500, contentType: 'application/json', body: '{}' })
      else await route.continue()
    }
    await bobPage.route('**/api/notifications', failPatch)
    await dialog.getByRole('button', { name: 'Mark all read' }).click()
    await expect(dialog.getByRole('alert')).toContainText('Could not mark notifications read')
    expect((await (await bobPage.request.get('/api/notifications?unread=1')).json()).unreadCount).toBeGreaterThan(0)
    await bobPage.unroute('**/api/notifications', failPatch)
    await dialog.getByRole('button', { name: 'Mark all read' }).click()
    await expect(dialog.getByRole('alert')).toHaveCount(0)
    await expect.poll(async () => (await (await bobPage.request.get('/api/notifications?unread=1')).json()).unreadCount).toBe(0)
    await dialog.getByRole('button', { name: 'Close' }).click()

    await bobPage.getByTitle('Settings', { exact: true }).click()
    const profile = bobPage.getByRole('dialog', { name: 'Your profile' })
    await profile.getByLabel('Display name').fill('Mobile Profile Test')
    await profile.getByRole('button', { name: 'Save changes' }).click()
    await expect(profile).toBeHidden()
    expect((await (await bobPage.request.get('/api/me')).json()).user.name).toBe('Mobile Profile Test')
    await bobPage.reload()
    await expect(bobPage.getByText('Mobile Profile Test').first()).toBeVisible()
    await bobPage.getByTitle('Sign out').click()
    await expect(bobPage.getByTestId('auth-identifier')).toBeVisible({ timeout: 30_000 })
    expect((await bobPage.request.get('/api/me')).status()).toBe(401)
  } finally {
    await dumpDiagnostics(testInfo)
    await alicePage.close(); await bobPage.close()
  }
})
