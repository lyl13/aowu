import { describe, expect, it } from 'vitest';
import { transitionProcessingOrder } from '../src/services/processing-state.js';

describe('processing order state machine', () => {
  // 基础转换
  it('allows cancellation before submission', () => {
    expect(transitionProcessingOrder({ status: 'cooling', reminderStage: 0 }, 'cancel').status).toBe('cancelled');
  });
  it('suspends first reminder and permanently suspends second reminder', () => {
    expect(transitionProcessingOrder({ status: 'awaiting_confirmation', reminderStage: 1 }, 'suspend').status).toBe('suspended');
    expect(transitionProcessingOrder({ status: 'awaiting_confirmation', reminderStage: 2 }, 'suspend').status).toBe('suspended_final');
  });
  it('does not allow cancellation on submitted or terminal states', () => {
    expect(() => transitionProcessingOrder({ status: 'submitted', reminderStage: 1 }, 'cancel')).toThrow('当前状态不能取消代加工');
    expect(() => transitionProcessingOrder({ status: 'cancelled', reminderStage: 1 }, 'cancel')).toThrow('当前状态不能取消代加工');
  });

  // V1 人工交接：submit → pending_handover
  it('submit enters pending_handover (not submitted)', () => {
    const result = transitionProcessingOrder({ status: 'awaiting_confirmation', reminderStage: 1 }, 'submit');
    expect(result.status).toBe('pending_handover');
  });
  it('submit from cooling enters pending_handover', () => {
    expect(transitionProcessingOrder({ status: 'cooling', reminderStage: 0 }, 'submit').status).toBe('pending_handover');
  });
  it('submit from suspended enters pending_handover', () => {
    expect(transitionProcessingOrder({ status: 'suspended', reminderStage: 1 }, 'submit').status).toBe('pending_handover');
  });
  it('submit from suspended_final enters pending_handover', () => {
    expect(transitionProcessingOrder({ status: 'suspended_final', reminderStage: 2 }, 'submit').status).toBe('pending_handover');
  });
  it('submit from submission_failed enters pending_handover', () => {
    expect(transitionProcessingOrder({ status: 'submission_failed', reminderStage: 1 }, 'submit').status).toBe('pending_handover');
  });

  // mark_handover_done
  it('mark_handover_done from pending_handover enters handover_completed', () => {
    expect(transitionProcessingOrder({ status: 'pending_handover', reminderStage: 1 }, 'mark_handover_done').status).toBe('handover_completed');
  });
  it('mark_handover_done from non-pending_handover throws 409', () => {
    expect(() => transitionProcessingOrder({ status: 'awaiting_confirmation', reminderStage: 1 }, 'mark_handover_done')).toThrow('只有待人工交接的订单可以标记为已完成');
  });

  // 可从 pending_handover 取消
  it('allows cancellation from pending_handover', () => {
    expect(transitionProcessingOrder({ status: 'pending_handover', reminderStage: 1 }, 'cancel').status).toBe('cancelled');
  });
  // 不可从 handover_completed 取消
  it('does not allow cancellation from handover_completed', () => {
    expect(() => transitionProcessingOrder({ status: 'handover_completed', reminderStage: 1 }, 'cancel')).toThrow('当前状态不能取消代加工');
  });

  // submitted 保留但 V1 不可达
  it('does not allow cancel from submitted (historical compatibility)', () => {
    expect(() => transitionProcessingOrder({ status: 'submitted', reminderStage: 1 }, 'cancel')).toThrow('当前状态不能取消代加工');
  });
});