import { describe, expect, it } from 'vitest'
import { validateAskAccepted, validateAskEvent, validateAskTask, validateAskThreadList } from './contract'

describe('qa/contract（对齐 api-f3.md @ f814cb1）', () => {
  it('validateAskAccepted 校验 202 响应必填字段', () => {
    expect(
      validateAskAccepted({
        paper_id: 'p1',
        task_id: 't1',
        thread_id: 'th1',
        user_message_id: 'm1',
        assistant_message_id: 'm2',
      }),
    ).toEqual([])
    expect(validateAskAccepted({ paper_id: 'p1', task_id: 't1' }).length).toBeGreaterThan(0)
  })

  it('validateAskThreadList 校验线程与消息结构及 rects 范围', () => {
    const valid = {
      paper_id: 'p1',
      items: [
        {
          id: 'th1',
          paper_id: 'p1',
          title: 'Sparse routing',
          created_at: '2026-12-11T00:00:00Z',
          updated_at: '2026-12-11T00:00:01Z',
          messages: [
            {
              id: 'm1',
              thread_id: 'th1',
              role: 'user',
              status: 'complete',
              action: 'explain_zh',
              lang: 'zh',
              question: null,
              selection: {
                page: 1,
                text: 'Sparse routing',
                rects: [[0.1, 0.2, 0.5, 0.25]],
                mapped_block_ids: ['b-1a'],
                mapping: 'blocks',
              },
              content: null,
              anchors: [],
              discarded_anchor_count: 0,
              error: null,
              task_id: null,
              created_at: '2026-12-11T00:00:00Z',
              updated_at: '2026-12-11T00:00:00Z',
            },
          ],
        },
      ],
    }
    expect(validateAskThreadList(valid)).toEqual([])

    const badRect = structuredClone(valid)
    badRect.items[0].messages[0].selection!.rects = [[0.5, 0.2, 0.5, 0.25]]
    expect(validateAskThreadList(badRect).length).toBeGreaterThan(0)
  })

  it('validateAskTask 要求 kind=ask 与合法 phase', () => {
    const base = {
      id: 't1',
      paper_id: 'p1',
      kind: 'ask',
      status: 'running',
      progress: { phase: 'map', message: '映射中' },
      error: null,
      last_event_id: 2,
      created_at: '2026-12-11T00:00:00Z',
      updated_at: '2026-12-11T00:00:01Z',
    }
    expect(validateAskTask(base)).toEqual([])
    expect(validateAskTask({ ...base, kind: 'guide' }).length).toBeGreaterThan(0)
    expect(validateAskTask({ ...base, progress: { phase: 'unknown', message: '' } }).length).toBeGreaterThan(0)
  })

  it('validateAskEvent 校验五种 SSE 事件', () => {
    const common = { task_id: 't1', paper_id: 'p1', thread_id: 'th1', message_id: 'm2' }
    expect(
      validateAskEvent('progress', { ...common, status: 'running', progress: { phase: 'generate', message: '生成中' }, action: 'explain_zh' }, 't1'),
    ).toEqual([])
    expect(validateAskEvent('thinking', { ...common, attempt: 1, delta: '思考' }, 't1')).toEqual([])
    expect(validateAskEvent('answer_delta', { ...common, attempt: 1, delta: '回答' }, 't1')).toEqual([])
    expect(validateAskEvent('done', { ...common, status: 'succeeded' }, 't1')).toEqual([])
    expect(
      validateAskEvent('error', { ...common, status: 'failed', error: { code: 'PROVIDER_TIMEOUT', message: '超时', retryable: true } }, 't1'),
    ).toEqual([])
    expect(validateAskEvent('answer_delta', { ...common, attempt: 0, delta: 'bad' }, 't1').length).toBeGreaterThan(0)
  })
})
