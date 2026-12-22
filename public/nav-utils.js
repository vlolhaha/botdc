/**
 * Helper thuần cho sidebar (dùng chung web + test node).
 *
 * `classList.toggle(token, force)` coi `force === undefined` như KHÔNG truyền
 * tham số -> tự đảo class. Vì vậy mọi điều kiện active phải là boolean thật,
 * không được trả về `undefined`/chuỗi rỗng.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NavUtils = api;
})(typeof self !== 'undefined' ? self : this, function () {
  /**
   * Mục nav có active không: đúng view hiện tại, hoặc thuộc nhóm đang mở.
   * Luôn trả boolean (true/false).
   */
  function isNavItemActive(item, currentView, openGroups) {
    const view = String((item && item.view) || '');
    const group = String((item && item.navGroup) || '');
    const groups = Array.isArray(openGroups) ? openGroups : [];
    const sameView = view !== '' && view === String(currentView || '');
    const inOpenGroup = group !== '' && groups.includes(group);
    return !!(sameView || inOpenGroup);
  }

  return { isNavItemActive };
});
