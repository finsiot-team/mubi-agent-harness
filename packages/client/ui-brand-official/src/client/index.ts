/** 为 Harness 侧栏与欢迎区品牌插槽提供 Mubi 图标与名称，并保留首页背景交互层。 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { PixelWhale } from './home-whale/PixelWhale.tsx'
import { OfficialBrandMark, OfficialBrandName } from './Brand.tsx'
import { BrandUpdateToggleBadge, BrandVersionBar } from './VersionUpdater.tsx'

/** Required services: the UI slot registry, and `theme`, whose owner publishes the `useTheme` prop the whale reads. */
export const inject = ['slots', 'theme']

/**
 * 在所有构建 profile 中注册 Mubi 侧栏与欢迎区品牌及首页背景层，等待插槽声明并随其生命周期清理。
 * @param ctx - 浏览器客户端根上下文。
 */
export function apply(ctx: ClientContext): void {
  ctx.slots.inject('conversation.hero.frame', () => ctx.slots.register({
    name: 'conversation.hero.frame',
    id: 'pixel-whale',
  }, PixelWhale))
  ctx.slots.inject('sidebar.brand.mark', () =>
    ctx.slots.inject('sidebar.brand.name', function* () {
      yield ctx.slots.register({ name: 'sidebar.brand.mark' }, OfficialBrandMark)
      yield ctx.slots.register({ name: 'sidebar.brand.name' }, OfficialBrandName)
    }))
  ctx.slots.inject('sidebar.brand.version', () =>
    ctx.slots.register({ name: 'sidebar.brand.version' }, BrandVersionBar))
  ctx.slots.inject('sidebar.toggle.badge', () =>
    ctx.slots.register({ name: 'sidebar.toggle.badge' }, BrandUpdateToggleBadge))
  // 欢迎区由会话模块独立声明，单独等待以免阻塞侧栏品牌的展示。
  ctx.slots.inject('conversation.hero.brand.mark', () =>
    ctx.slots.register({ name: 'conversation.hero.brand.mark' }, OfficialBrandMark))
}
