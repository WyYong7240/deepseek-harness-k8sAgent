import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const { chromium } = createRequire(new URL('../../../apps/web/package.json', import.meta.url))('playwright')
const expected = new URL(process.env.K8S_DSH_BROWSER_BASE ?? 'http://127.0.0.1:3094')
const launch = readFileSync(process.env.K8S_DSH_BROWSER_LOG, 'utf8')
  .match(/dsh web: (https?:\/\/\S+)/)?.[1]
assert.ok(launch && new URL(launch).origin === expected.origin, 'Expected an isolated DSH launch URL')
const role = process.env.K8S_DSH_BROWSER_ROLE
const mobile = role === 'viewer'
const browser = await chromium.launch({ channel: 'chrome' })
let page
try {
  page = await browser.newPage({ locale: 'zh-CN', colorScheme: mobile ? 'dark' : 'light',
    viewport: mobile ? { width: 390, height: 850 } : { width: 1400, height: 920 }, hasTouch: mobile })
  const failures = []
  page.on('pageerror', error => failures.push(error.message))
  await page.goto(launch, { timeout: 20000 })
  await page.getByRole('button', { name: '继续', exact: true }).click({ timeout: 3000 }).catch(() => {})
  const entry = page.getByRole('button', { name: 'Kubernetes 自愈', exact: true })
  const expand = page.locator('[data-sidebar-opener]').first()
  if (!await entry.isVisible() && await expand.isVisible()) await expand.click()
  await entry.click({ timeout: 12000 })
  const main = page.getByRole('main', { name: 'Kubernetes 自愈工作台' })
  const openMask = page.locator('[data-sidebar-drawer]:not([data-sidebar-collapsed]) > [data-sidebar-mask]')
  if (mobile && await openMask.isVisible()) await page.locator('[data-sidebar-toggle]').click()
  const login = main.getByRole('button', { name: '登录', exact: true })
  await login.waitFor({ timeout: 12000 })
  await main.getByLabel('账号', { exact: true }).fill('local-owner')
  await main.getByLabel('密码', { exact: true }).fill('test-password-for-local-only')
  await login.click()
  await main.getByRole('heading', { name: '选择工单' }).waitFor({ timeout: 12000 })
  const orders = page.getByRole('region', { name: '工单栏' })
  if (mobile && await page.locator('[data-sidebar-drawer][data-sidebar-collapsed]').count()) await expand.click()
  if (role === 'operator') {
    const filter = orders.getByLabel('工单状态')
    await filter.selectOption('CANCELED')
    await orders.getByText('此筛选条件下暂无工单').waitFor()
    await filter.selectOption('')
  }
  await orders.locator('button.k8s-order-row').first().click({ timeout: 12000 })
  assert.equal(await page.locator('iframe').count(), 0)
  assert.equal(await page.locator('[data-row-key^="session:"]').count(), 0)
  if (role === 'operator') {
    await main.getByRole('button', { name: '校验', exact: true }).click()
    await main.getByRole('heading', { name: /方案 v2 · 校验通过/ }).waitFor()
    await main.getByRole('button', { name: '分批与资源', exact: true }).click()
    await main.getByRole('heading', { name: '已验证的回退版本' }).waitFor()
    await main.getByRole('button', { name: '执行与恢复', exact: true }).click()
    await main.getByRole('region', { name: '受控执行与健康验证' }).waitFor()
  }
  await main.getByRole('button', { name: '审批', exact: true }).click()
  const approval = main.getByRole('region', { name: '方案审批' })
  if (role === 'operator') {
    await approval.getByText(/校验通过，可申请审批/).waitFor()
    await approval.getByLabel('操作原因').fill('原生控制台验收')
    await approval.getByRole('button', { name: '申请审批' }).click()
    await approval.getByRole('button', { name: '同意', exact: true }).waitFor()
    await approval.getByLabel('操作原因').fill('审阅封存测试方案')
    await approval.getByRole('button', { name: '同意', exact: true }).click()
    await approval.getByRole('heading', { name: '审批已通过' }).waitFor()
  } else {
    await approval.getByText(/申请人 local-owner/).first().waitFor()
    for (const name of ['申请审批', '同意', '撤销批准']) {
      assert.equal(await approval.getByRole('button', { name, exact: true }).count(), 0)
    }
    assert.equal(await approval.getByLabel('操作原因').count(), 0)
  }
  const horizontalOverflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth ||
    document.querySelector('.k8s-main').scrollWidth > document.querySelector('.k8s-main').clientWidth)
  assert.equal(horizontalOverflow, false)
  const file = process.env.K8S_DSH_BROWSER_CAPTURE
  if (file) await page.screenshot({ path: file, animations: 'disabled' })
  await main.getByRole('button', { name: '返回普通会话' }).click()
  await main.waitFor({ state: 'detached' })
  await orders.waitFor({ state: 'detached' })
  assert.deepEqual(failures, [])
  console.log(`Native console passed for ${role}`)
} catch (error) {
  console.error(error.message.replace(/([?&]token=)[\w-]+/g, '$1[redacted]'))
  const file = process.env.K8S_DSH_BROWSER_CAPTURE
  if (file && page) await page.screenshot({ path: file, animations: 'disabled' }).catch(() => {})
  if (page) console.error(`${role}: ${(await page.locator('body').innerText()).slice(-1100)}`)
  process.exitCode = 1
} finally { await browser.close() }
