<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import { SwipeCell, type SwipeCellInstance, type SwipeCellPosition } from 'vant/es/swipe-cell'
// 复用现有 Vant 的横向手势识别，只加载滑动行需要的样式。
import 'vant/es/swipe-cell/index.css'
import type { Transaction } from '../domain'

/** 行内容由列表提供，支出才开放复制入口，收入继续支持普通点击编辑。 */
const props = defineProps<{ item: Transaction; label: string; compact?: boolean }>()
/** 同一列表共用展开 id，打开新行时自动收起上一行。 */
const openedId = defineModel<string | null>('openedId', { default: null })
/** 数据写入仍交给根组件，滑动和点击本身不改变账目。 */
const emit = defineEmits<{ edit: [item: Transaction]; repeat: [item: Transaction] }>()
// 独立控件 id 将键盘入口与右侧操作区关联。
const actionId = useId()
// 保存 DOM 与 Vant 实例，负责外部点击、方向键及关闭后的焦点位置。
const container = ref<HTMLElement>()
const cell = ref<SwipeCellInstance>()
const rowButton = ref<HTMLButtonElement>()
const repeatButton = ref<HTMLButtonElement>()
const expanded = ref(false)

/** 右滑、Escape 或外部操作都只收起本行，不触发编辑。 */
function close() {
  cell.value?.close('cell')
}

/** Vant 已过滤滑动产生的点击；展开时点正文只收起，点右侧才请求确认。 */
function handleClick(position: SwipeCellPosition) {
  if (position === 'cell' && !expanded.value) emit('edit', props.item)
  if (position === 'right' && expanded.value && props.item.type === 'expense') {
    // 确认窗关闭后回到正文按钮，避免焦点落入已经收起的操作区。
    rowButton.value?.focus({ preventScroll: true })
    emit('repeat', props.item)
  }
}

/** 方向键为不能使用触摸手势的用户提供同等入口。 */
function handleKeydown(event: KeyboardEvent) {
  if (props.item.type !== 'expense') return
  if (event.key === 'ArrowLeft') {
    event.preventDefault()
    cell.value?.open('right')
    repeatButton.value?.focus({ preventScroll: true })
  } else if (expanded.value && (event.key === 'ArrowRight' || event.key === 'Escape')) {
    event.preventDefault()
    event.stopPropagation()
    close()
    rowButton.value?.focus({ preventScroll: true })
  }
}

/** 鼠标点击和键盘离开本行也收起；触屏的纵向滚动仍由 Vant 判断。 */
function closeOutside(event: Event) {
  if (expanded.value && !container.value?.contains(event.target as Node)) close()
}

// 共享 id 只协调同一列表，销毁列表时不会残留跨页面状态。
watch(openedId, (id) => { if (id !== props.item.id && expanded.value) close() })
onMounted(() => {
  document.addEventListener('pointerdown', closeOutside)
  document.addEventListener('focusin', closeOutside)
})
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', closeOutside)
  document.removeEventListener('focusin', closeOutside)
})
</script>

<template>
  <div ref="container" class="swipe-transaction" @keydown="handleKeydown">
    <SwipeCell
      ref="cell"
      :disabled="item.type !== 'expense'"
      :right-width="item.type === 'expense' ? 96 : 0"
      :threshold="0.35"
      @open="expanded = true; openedId = item.id"
      @close="expanded = false; openedId === item.id && (openedId = null)"
      @click="handleClick"
    >
      <button
        ref="rowButton"
        type="button"
        :class="compact ? 'compact-transaction' : 'transaction-row'"
        :aria-expanded="item.type === 'expense' ? expanded : undefined"
        :aria-controls="item.type === 'expense' ? actionId : undefined"
        :aria-description="item.type === 'expense' ? '向左滑动或按左方向键显示再记一笔，右方向键或 Escape 收起' : undefined"
      ><slot /></button>
      <template v-if="item.type === 'expense'" #right>
        <button
          :id="actionId"
          ref="repeatButton"
          type="button"
          class="swipe-repeat-button"
          :tabindex="expanded ? 0 : -1"
          :aria-hidden="!expanded"
          :aria-label="`再记一笔：${label}`"
        >再记一笔</button>
      </template>
    </SwipeCell>
  </div>
</template>
