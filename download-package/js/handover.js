// V1 人工交接前端状态映射与权限控制
var processingStatusLabel = {
  cooling: '冷静期',
  awaiting_confirmation: '待确认',
  suspended: '已暂挂',
  suspended_final: '已暂挂（最终）',
  pending_handover: '待人工交接',
  handover_completed: '已人工交接',
  submitted: '生产中',
  submission_failed: '提交失败',
  cancelled: '已取消'
};

function hasProcessingPermission(mode) {
  if (!currentMember || !currentMember.permissions) {
    return currentMember && currentMember.role === '管理员';
  }
  if (currentMember.role === '管理员') return true;
  var p = currentMember.permissions['生产订单'];
  if (!p) return false;
  return mode === 'view' ? !!(p.view || p.edit) : !!p.edit;
}

function applyNavigationPermissions() {
  var hasView = hasProcessingPermission('view');
  var queueBtn = document.querySelector('nav button[data-page="processingQueue"]');
  if (queueBtn) queueBtn.style.display = hasView ? '' : 'none';
  var topCard = document.getElementById('processingQueueCard');
  if (topCard) topCard.style.display = hasView ? '' : 'none';
}

// 标记已人工交接按钮
document.addEventListener('DOMContentLoaded', function () {
  var btn = document.getElementById('markHandoverDoneButton');
  if (btn) {
    btn.onclick = function () {
      var dialog = document.getElementById('processingReminderDialog');
      if (!dialog) return;
      var orderId = dialog.dataset && dialog.dataset.orderId;
      if (!orderId) { toast('未找到待操作订单'); return; }
      apiFetch('/processing-orders/' + orderId + '/action', {
        method: 'POST',
        body: JSON.stringify({ action: 'mark_handover_done', handoverNote: '人工已交接' })
      }).then(function () {
        toast('已标记为已人工交接');
        dialog.close();
        if (typeof refreshProcessingStates === 'function') refreshProcessingStates();
      }).catch(function (e) {
        toast('操作失败：' + e.message);
      });
    };
  }
});