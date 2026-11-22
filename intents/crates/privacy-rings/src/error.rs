#[derive(Debug)]
pub struct ShieldedError(pub(crate) String);

impl core::fmt::Display for ShieldedError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ShieldedError {}

pub(crate) fn error(context: &str) -> impl Fn(&dyn core::fmt::Display) -> ShieldedError + '_ {
    move |cause| ShieldedError(format!("{context}: {cause}"))
}
