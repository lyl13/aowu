import { describe, expect, it } from 'vitest';
import { transitionProcessingOrder } from '../src/services/processing-state.js';

describe('processing order state machine', () => {
  it('allows cancellation before submission', () => {
    expect(transitionProcessingOrder({ status: 'cooling', reminderStage: 0 }, 'cancel').status).toBe('cancelled');
  });
  it('suspends first reminder and permanently suspends second reminder', () => {
    expect(transitionProcessingOrder({ status: 'awaiting_confirmation', reminderStage: 1 }, 'suspend').status).toBe('suspended');
    expect(transitionProcessingOrder({ status: 'awaiting_confirmation', reminderStage: 2 }, 'suspend').status).toBe('suspended_final');
  });
  it('does not allow cancellation after submission', () => {
    expect(() => transitionProcessingOrder({ status: 'submitted', reminderStage: 1 }, 'cancel')).toThrow('当前状态不能取消代加工');
  });
});
