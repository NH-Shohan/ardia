use super::*;
use crate::folder_opening::FolderOpening;
use crate::settings::NewTabPosition;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum NewTabSource {
    #[default]
    Elsewhere,
    NewTabCommand,
}

impl NewTab {
    pub fn by_command() -> Self {
        NewTab {
            source: NewTabSource::NewTabCommand,
            ..NewTab::default()
        }
    }
}

impl NewTab {
    fn is_plain_command(&self) -> bool {
        self.source == NewTabSource::NewTabCommand
            && !self.background
            && self.url.is_none()
            && self.snapshot.is_none()
            && self.pin.is_none()
            && self.group.is_none()
            && self.container.is_none()
    }
}

impl Tx<'_> {
    pub(super) fn empty_tab_to_reuse(
        &self,
        window: &BrowserWindow,
        profile: &ProfileId,
        spec: &NewTab,
    ) -> Option<TabId> {
        if !self.s.settings.reuse_empty_new_tab
            || self.s.new_tab_opens_bar()
            || !spec.is_plain_command()
        {
            return None;
        }
        let empty = |id: &&TabId| {
            self.s.tabs.get(*id).is_some_and(|tab| {
                tab.profile_id == *profile
                    && tab.container_id.is_none()
                    && self.s.is_empty_card_tab(tab)
            }) && !self.s.in_pinned_container(id.as_str())
        };
        window
            .active_tab_ids
            .get(profile)
            .filter(empty)
            .or_else(|| window.tab_ids.iter().find(empty))
            .cloned()
    }

    pub(super) fn move_in_as_new_tab(
        &mut self,
        id: &TabId,
        window: &WindowId,
    ) -> Result<(), ActionError> {
        let target = self.require_window(window)?;
        let tab = self.require_tab(id)?;
        let current = target.active_tab_ids.get(&tab.profile_id).cloned();
        let index = self.insertion_index(&target, &tab, false);
        self.move_tab(id, window, index)?;
        self.join_current_group(id, current.as_ref());
        if let Some(current) = current.filter(|_| self.s.group_of(id.as_str()).is_some())
            && let Some(mut placed) = self.s.windows.get(window).map(|w| (**w).clone())
        {
            placed.tab_ids.retain(|t| t != id);
            let at = self.after_panes(&placed, &current);
            placed.tab_ids.insert(at, id.clone());
            if let Some(w) = self.window_mut(window) {
                w.tab_ids = placed.tab_ids;
            }
            self.reorder_window(window);
        }
        Ok(())
    }

    pub(super) fn join_current_group(&mut self, id: &TabId, current: Option<&TabId>) {
        let Some(tab) = self.s.tabs.get(id).filter(|t| t.pin.is_none()) else {
            return;
        };
        let position = crate::strip_mode::new_tab_position_in(self.s, tab.window_id.as_str());
        if position != NewTabPosition::NextToCurrent {
            return;
        }
        let group = current
            .filter(|current| !self.s.in_pinned_container(current.as_str()))
            .and_then(|current| self.s.group_of(current.as_str()))
            .filter(|g| g.window_id == tab.window_id && g.profile_id == tab.profile_id)
            .map(|g| g.id.clone());
        if let Some(group) = group {
            let window = tab.window_id.clone();
            self.join_group(&group, id);
            if let Some(w) = self.window_mut_as(&window, Topics::CHROME) {
                w.chrome.folder_opening = Some(FolderOpening {
                    tab: id.clone(),
                    folder: group,
                    moved: false,
                });
            }
        }
    }
}
