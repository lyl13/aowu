export type ProcessingStatus = 'cooling' | 'awaiting_confirmation' | 'suspended' | 'suspended_final' | 'submitted' | 'submission_failed' | 'cancelled';
export type ProcessingAction = 'submit' | 'cancel' | 'suspend';

export interface ProcessingState {
  status: ProcessingStatus;
  reminderStage: number;
}

export function transitionProcessingOrder(state: ProcessingState, action: ProcessingAction): ProcessingState {
  if (action === 'cancel') {
    if (!['cooling','awaiting_confirmation','suspended','suspended_final','submission_failed'].includes(state.status)) throw new Error('当前状态不能取消代加工');
    return { ...state, status: 'cancelled' };
  }
  if (action === 'suspend') {
    if (!['cooling','awaiting_confirmation'].includes(state.status)) throw new Error('只有冷静期或待确认订单可以挂起');
    if (state.status === 'cooling') return { status: 'suspended_final', reminderStage: state.reminderStage };
    return { status: state.reminderStage >= 2 ? 'suspended_final' : 'suspended', reminderStage: state.reminderStage };
  }
  if (!['cooling','awaiting_confirmation','suspended','suspended_final','submission_failed'].includes(state.status)) throw new Error('当前状态不能提交生产');
  return { ...state, status: 'submitted' };
}
