<script setup lang="ts">
import { ref } from 'vue'
import { formatMoney, type Category, type Transaction } from '../domain'
import { useSheetFocus } from '../useSheetFocus'

/** 确认窗只展示复制内容，日期在实际确认写入时重新取今天。 */
const props = defineProps<{ item: Transaction; category?: Category; saving: boolean; error: string }>()
/** 取消不写数据，确认交给根组件处理并返回可重试的保存错误。 */
const emit = defineEmits<{ close: []; confirm: [] }>()
// 初始焦点落在取消按钮上，既不唤起键盘，也避免误按回车就新增。
const panel = ref<HTMLElement>()
useSheetFocus(panel, () => { if (!props.saving) emit('close') })
</script>

<template>
  <div class="repeat-dialog-backdrop" @click.self="!saving && emit('close')">
    <section ref="panel" class="repeat-dialog" role="dialog" aria-modal="true" aria-label="确认再记一笔">
      <h2>再记一笔？</h2>
      <p>将按以下内容新增一笔今天的支出。</p>
      <dl class="repeat-entry-preview">
        <div><dt>金额</dt><dd class="expense">{{ formatMoney(item.amountCents) }}</dd></div>
        <div><dt>分类</dt><dd>{{ category?.icon }} {{ category?.name ?? '分类不可用' }}{{ category && !category.active ? '（已停用）' : '' }}</dd></div>
        <div v-if="item.note"><dt>备注</dt><dd>{{ item.note }}</dd></div>
        <div><dt>日期</dt><dd>今天</dd></div>
      </dl>
      <p v-if="error" class="form-error" role="alert">{{ error }}</p>
      <div class="repeat-dialog-actions">
        <button type="button" class="secondary-button" :disabled="saving" @click="emit('close')">取消</button>
        <button type="button" class="primary-button" :disabled="saving" @click="emit('confirm')">{{ saving ? '正在保存…' : '确认记录' }}</button>
      </div>
    </section>
  </div>
</template>
