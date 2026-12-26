//! The desktop side of a team server: signing a device in, keeping a workspace's store in sync, sharing
//! and leaving one, and claims through the server. The contract is `docs/architecture/SYNC.md`; how an
//! answer changes the store is in the core (`openboard_core::sync`).
//!
//! The desktop shell uses [`Hub`] and maps its `team_call` command onto [`team_call`]. The `openboard`
//! command uses [`claims`]. Everything here blocks, so an async host calls it where that is fine.

mod account;
mod address;
pub mod claims;
mod engine;
mod error;
mod replica;
mod team;
mod tls;
mod tokens;
mod transport;

pub use account::{Account, Joining, Me, SignedIn, User, Workspace, share, share_into, sign_out};
pub use address::{InviteLink, Link, ServerAddress};
pub use engine::{Engine, Loaded, Observer, Phase, TeamState};
pub use error::{Error, Result};
pub use replica::{Progress, Replica, ServerInfo, Synced};
pub use team::{Hub, NewPlace, Open, Place, Shell, team_call};
pub use tokens::Tokens;
pub use transport::Client;
