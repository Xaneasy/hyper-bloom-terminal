//! Link groups and pop-out windows (M2 T2.5, T2.7).

pub mod link;
pub mod popout;

pub use link::{LinkChanged, LinkGroup, LinkHub};
pub use popout::PopoutRegistry;
