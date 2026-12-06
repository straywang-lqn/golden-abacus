<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import DatePickerSheet from './DatePickerSheet.vue'
import {
  dateInputToTimestamp,
  formatDateInput,
  parseDateInput,
  toCents,
  type Category,
  type EntryDraft,
  type Transaction,
  type TransactionType,
} from '../domain'
import { useSheetFocus } from '../useSheetFocus'

/** 新建时 editing 为 null；编辑时表单从该记录复制初值。 */
const props = defineProps<{
  categories: Category[]
  editing: Transaction | null
  initialDraft: EntryDraft | null
  saving: boolean
  saveError: string
}>()

/** 父组件拥有持久化状态，本组件只提交校验后的草稿或记录 id。 */
const emit = defineEmits<{
  close: []
  save: [draft: EntryDraft]
  delete: [id: string]
  copy: [item: Transaction]
}>()

// 抽屉每次通过 v-if 重新创建，因此这些值只需从 props 初始化一次。
const type = ref<TransactionType>((props.editing ?? props.initialDraft)?.type ?? 'expense')
const amount = ref(props.editing || props.initialDraft ? ((props.editing ?? props.initialDraft)!.amountCents / 100).toFixed(2) : '')
const categoryId = ref((props.editing ?? props.initialDraft)?.categoryId ?? '')
const note = ref((props.editing ?? props.initialDraft)?.note ?? '')
const date = ref(formatDateInput((props.editing ?? props.initialDraft)?.occurredAt ?? Date.now()))
// 日期草稿只在共享弹层确认后更新，取消不会改变表单中的已有日期。
const datePickerOpen = ref(false)

// error 是本地校验错误，saveError 是父组件返回的持久化错误。
const error = ref('')
const confirmDelete = ref(false)
// 复制后把焦点移到非输入控件，收起手机键盘并保留抽屉内的焦点循环。
const cancelButton = ref<HTMLButtonElement>()
const panel = ref<HTMLElement>()
useSheetFocus(panel, () => { if (!props.saving && !datePickerOpen.value) emit('close') })

// 编辑旧账目时保留其已停用分类，避免仅打开表单就迫使用户改分类。
const availableCategories = computed(() => props.categories
  .filter((category) => category.type === type.value && (category.active || category.id === props.editing?.categoryId))
  .sort((a, b) => a.order - b.order))

// 切换收支类型后清除不再属于可选集合的分类。
watch(type, () => {
  if (!availableCategories.value.some((category) => category.id === categoryId.value)) categoryId.value = ''
})

// “再记一笔”在同一抽屉切换草稿，保留最初打开入口供关闭时恢复焦点。
watch(() => props.initialDraft, (draft) => {
  if (!draft) return
  type.value = draft.type
  amount.value = (draft.amountCents / 100).toFixed(2)
  categoryId.value = draft.categoryId
  note.value = draft.note
  date.value = formatDateInput(draft.occurredAt)
  error.value = ''
  confirmDelete.value = false
  nextTick(() => {
    panel.value?.querySelector('form')?.scrollTo({ top: 0 })
    cancelButton.value?.focus({ preventScroll: true })
  })
})

/** 校验金额和分类，再把元字符串转换成整数分草稿。 */
function submit() {
  // 每次提交先清掉上一轮校验错误，避免用户修正后仍看到旧提示。
  error.value = ''
  const amountCents = toCents(amount.value)
  if (!amountCents) {
    error.value = '请输入大于 0 且最多两位小数的金额'
    return
  }
  // 以当前类型的可选分类复核，防止切换收支后提交失效分类。
  if (!availableCategories.value.some((category) => category.id === categoryId.value)) {
    error.value = '请选择分类'
    return
  }
  // 自定义日期按钮替代原生 required 输入后，在提交边界显式校验日历日期。
  if (!parseDateInput(date.value)) {
    error.value = '请选择有效日期'
    return
  }
  // 只提交领域层需要的普通草稿，记录 id 和审计时间由父组件统一生成。
  emit('save', {
    type: type.value,
    amountCents,
    categoryId: categoryId.value,
    note: note.value.trim(),
    occurredAt: dateInputToTimestamp(date.value, props.editing?.occurredAt),
  })
}
</script>

<template>
  <div class="sheet-backdrop" @click.self="!saving && $emit('close')">
    <section ref="panel" class="sheet entry-sheet" role="dialog" aria-modal="true" :aria-label="editing ? '编辑记录' : '记一笔'">
      <header class="sheet-header">
        <button ref="cancelButton" class="text-button" :disabled="saving" @click="$emit('close')">取消</button>
        <h1>{{ editing ? '编辑记录' : '记一笔' }}</h1>
        <span></span>
      </header>

      <!-- 表单提交保留原生键盘行为，日期选择与月份入口共用同一组件。 -->
      <form class="entry-form" @submit.prevent="submit">
        <div class="segmented-control" aria-label="记录类型">
          <button type="button" :class="{ active: type === 'expense' }" :aria-pressed="type === 'expense'" @click="type = 'expense'">支出</button>
          <button type="button" :class="{ active: type === 'income' }" :aria-pressed="type === 'income'" @click="type = 'income'">收入</button>
        </div>

        <label class="amount-field">
          <span>¥</span>
          <input
            data-initial-focus
            v-model="amount"
            inputmode="decimal"
            autocomplete="off"
            placeholder="0.00"
            aria-label="金额"
          >
        </label>

        <fieldset class="category-picker">
          <legend>选择分类</legend>
          <button
            v-for="category in availableCategories"
            :key="category.id"
            type="button"
            :class="{ selected: categoryId === category.id }"
            :aria-pressed="categoryId === category.id"
            @click="categoryId = category.id"
          >
            <span aria-hidden="true">{{ category.icon }}</span>
            <small>{{ category.name }}</small>
          </button>
        </fieldset>

        <label class="form-row">
          <span>备注 <small>可选</small></span>
          <input v-model="note" maxlength="40" placeholder="例如：午餐">
        </label>
        <div class="form-row">
          <span>日期</span>
          <button type="button" class="date-field-button" :aria-label="`选择记账日期，当前${date}`" aria-haspopup="dialog" :aria-expanded="datePickerOpen" @click="datePickerOpen = true">
            <span>{{ date.replaceAll('-', ' / ') }}</span>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 2v4m8-4v4M4 10h16M5 4h14a1 1 0 0 1 1 1v15H4V5a1 1 0 0 1 1-1Z" /></svg>
          </button>
        </div>

        <p v-if="error || saveError" class="form-error" role="alert">{{ error || saveError }}</p>

        <!-- 删除采用抽屉内二次确认，避免误触立即破坏数据。 -->
        <div v-if="editing" class="delete-area">
          <button type="button" class="secondary-button repeat-entry-button" :disabled="saving" @click="$emit('copy', editing)">再记一笔</button>
          <button v-if="!confirmDelete" type="button" class="danger-text" :disabled="saving" @click="confirmDelete = true">删除这笔记录</button>
          <div v-else class="inline-confirm" role="alert">
            <span>删除后无法恢复</span>
            <button type="button" @click="confirmDelete = false">取消</button>
            <button type="button" class="danger-button" :disabled="saving" @click="$emit('delete', editing.id)">确认删除</button>
          </div>
        </div>

        <button class="primary-button save-button" :disabled="saving" type="submit">
          {{ saving ? '正在保存…' : '保存这笔记录' }}
        </button>
      </form>
      <DatePickerSheet v-model:show="datePickerOpen" :value="date" mode="date" @confirm="date = $event" />
    </section>
  </div>
</template>
