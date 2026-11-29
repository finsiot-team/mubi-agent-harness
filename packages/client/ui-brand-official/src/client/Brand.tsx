import type { SidebarBrandMarkOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import mubiMark from './assets/mubi-mark.png'
import mubiWordmark from './assets/mubi-wordmark.png'

/**
 * 按侧栏展开或折叠时指定的尺寸展示 Mubi 安全帽图标，保留原图比例。
 * @param props - 侧栏提供的图标尺寸，单位为像素。
 * @returns 透明背景的 Mubi 图标。
 */
export function OfficialBrandMark({ size }: SidebarBrandMarkOwnerProps) {
  return <img src={mubiMark} alt="" aria-hidden="true" width={size} height={size}
    draggable={false} style={{ display: 'block', objectFit: 'contain' }} />
}

/**
 * 使用 Mubi 名称原图填充侧栏名称插槽，固定高度以避免图片加载时布局跳动。
 * 品牌组的外层按钮提供可访问名称，图片作为装饰不重复朗读。
 * @returns 保持原始宽高比的 Mubi 名称图片。
 */
export function OfficialBrandName() {
  return <img src={mubiWordmark} alt="" width={493 * 24 / 128} height={24}
    draggable={false} style={{ display: 'block', maxWidth: '100%', objectFit: 'contain' }} />
}
