export type ProcessingStatus = 'cooling' | 'awaiting_confirmation' | 'suspended' | 'suspended_final' | 'pending_handover' | 'handover_completed' | 'submitted' | 'submission_failed' | 'cancelled';
export type ProcessingAction = 'submit' | 'cancel' | 'suspend' | 'mark_handover_done';

export interface ProcessingState {
  status: ProcessingStatus;
  reminderStage: number;
}

export function transitionProcessingOrder(state: ProcessingState, action: ProcessingAction): ProcessingState {
  if (action === 'cancel') {
    if (!['cooling','awaiting_confirmation','suspended','suspended_final','pending_handover','submission_failed'].includes(state.status)) throw new Error('当前状态不能取消代加工');
    return { ...state, status: 'cancelled' };
  }
  if (action === 'suspend') {
    if (!['cooling','awaiting_confirmation'].includes(state.status)) throw new Error('只有冷静期或待确认订单可以挂起');
    if (state.status === 'cooling') return { status: 'suspended_final', reminderStage: state.reminderStage };
    return { status: state.reminderStage >= 2 ? 'suspended_final' : 'suspended', reminderStage: state.reminderStage };
  }
  if (action === 'mark_handover_done') {
    if (state.status !== 'pending_handover') throw new Error('只有待人工交接的订单可以标记为已完成');
    return { ...state, status: 'handover_completed' };
  }
  // V1 妙应关闭：submit 统一进入 pending_handover（人工交接），不进入 submitted。
  // submitted 保留兼容历史数据，V1 无路由可达；未来接通妙应时新增 submit_miaoying 动作。
  if (action === 'submit') {
    if (!['cooling','awaiting_confirmation','suspended','suspended_final','submission_failed'].includes(state.status)) throw new Error('当前状态不能提交生产');
    return { ...state, status: 'pending_handover' };
  }
  throw new Error('未知操作');
}
