// Browse all indexed players with sorting and pagination.
import { api } from './api.js';
import { playerTable } from './search.js';
import { $, emptyState, fmtNumber, getParam, loadingLine, notice, pager, setParams } from './utilities.js';

export async function init() {
  const sort = $('#sort');
  const box = $('#browse-results');
  const count = $('#browse-count');
  const state = { page: Number(getParam('page') || 1), sort: getParam('sort') || 'newest' };
  if (['newest', 'name', 'id'].includes(state.sort)) sort.value = state.sort;
  else state.sort = 'newest';

  async function load() {
    setParams({ page: state.page, sort: state.sort === 'newest' ? null : state.sort });
    box.replaceChildren(loadingLine('Loading players…'));
    try {
      const data = await api.get(`/api/players?page=${state.page}&limit=24&sort=${state.sort}`);
      count.textContent = `${fmtNumber(data.total)} indexed players`;
      if (data.total === 0) {
        box.replaceChildren(emptyState('No players indexed yet', 'The scanner adds players as it verifies profiles. Check the Scanner page for progress.'));
        return;
      }
      box.replaceChildren(
        playerTable(data.results),
        pager({
          page: data.page,
          totalPages: data.total_pages,
          total: data.total,
          noun: 'players',
          onPage: (p) => {
            state.page = p;
            load();
            window.scrollTo({ top: 0, behavior: 'smooth' });
          },
        }),
      );
    } catch (error) {
      box.replaceChildren(notice(`Players could not be loaded: ${error.message}`, 'error'));
    }
  }

  sort.addEventListener('change', () => {
    state.sort = sort.value;
    state.page = 1;
    load();
  });
  await load();
}
