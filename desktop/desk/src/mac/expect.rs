use super::*;

impl Desk {
    pub(super) fn condition(&self, app: &App, condition: &Condition) -> Result<outcome::Check, Failure> {
        let pid = app.pid;
        let live = |index: u32| -> Result<Option<El>, Failure> {
            let observed = self
                .cache
                .get(&pid)
                .and_then(|s| s.observed(index))
                .ok_or_else(|| fail(ErrorCode::BadIndex, format!("no element {index} in the latest observation; observe again")))?;
            match self.element(pid, index) {
                Ok(e) => Ok(Some(e)),
                Err(e) if e.code == ErrorCode::BadIndex && !cancellation::cancelled() && dead(&observed) => Ok(None),
                Err(e) => Err(e),
            }
        };
        outcome::condition(
            condition,
            live,
            secure_element,
            |e| attr(e, "AXValue").as_ref().and_then(held),
            || windows::titles(&app_element(pid)),
        )
    }
}
