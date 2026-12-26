//! HTTPS with a certificate of the server's own, for a server inside the desktop app. Nobody vouches for
//! it: clients accept exactly the certificate whose fingerprint came with their invite.

use std::path::Path;
use std::sync::Arc;

use sha2::{Digest, Sha256};
use tokio_rustls::TlsAcceptor;
use tokio_rustls::rustls::ServerConfig;
use tokio_rustls::rustls::crypto::aws_lc_rs;
use tokio_rustls::rustls::pki_types::pem::PemObject;
use tokio_rustls::rustls::pki_types::{CertificateDer, PrivateKeyDer};

use crate::folder::write_private_file;
use crate::secrets::hex;

pub(crate) const CERTIFICATE_FILE: &str = "certificate.pem";
pub(crate) const KEY_FILE: &str = "key.pem";

/// What a server proves itself with over TLS. Cheap to clone.
#[derive(Clone)]
pub struct Certificate {
    fingerprint: String,
    acceptor: TlsAcceptor,
}

impl Certificate {
    /// The SHA-256 of the certificate (DER) in lowercase hex, for `cert=sha256:…` in invite links.
    pub fn fingerprint(&self) -> &str {
        &self.fingerprint
    }

    pub(crate) fn acceptor(&self) -> &TlsAcceptor {
        &self.acceptor
    }

    /// Loads the certificate in the data folder, or makes one. Only whoever has the folder's lock may
    /// call this, or two could make one each.
    pub(crate) fn in_folder(data: &Path) -> Result<Self, String> {
        let (certificate, key) = (data.join(CERTIFICATE_FILE), data.join(KEY_FILE));
        let failed =
            |path: &Path, error: &dyn std::fmt::Display| format!("Can't use the file {}: {error}", path.display());
        if !certificate.try_exists().map_err(|error| failed(&certificate, &error))? {
            let (certificate_pem, key_pem) = make().map_err(|error| format!("Can't make a certificate: {error}"))?;
            // The key first: with the certificate there, both are. A key alone is from a start that was cut
            // off, before anybody could have seen its certificate.
            write_private_file(&key, key_pem.as_bytes()).map_err(|error| failed(&key, &error))?;
            write_private_file(&certificate, certificate_pem.as_bytes())
                .map_err(|error| failed(&certificate, &error))?;
        }
        // One that can't be used isn't replaced: everybody who joined trusts only this one.
        let chain: Vec<CertificateDer<'static>> = CertificateDer::pem_file_iter(&certificate)
            .and_then(Iterator::collect)
            .map_err(|error| failed(&certificate, &error))?;
        let own = chain.first().ok_or_else(|| failed(&certificate, &"there is no certificate in it"))?;
        let fingerprint = hex(&Sha256::digest(own));
        let private = PrivateKeyDer::from_pem_file(&key).map_err(|error| failed(&key, &error))?;
        // Named here, because the process may have another default.
        let mut config = ServerConfig::builder_with_provider(Arc::new(aws_lc_rs::default_provider()))
            .with_safe_default_protocol_versions()
            .map(|builder| builder.with_no_client_auth())
            .and_then(|builder| builder.with_single_cert(chain, private))
            .map_err(|error| failed(&certificate, &error))?;
        config.alpn_protocols = vec![b"http/1.1".to_vec()];
        Ok(Self { fingerprint, acceptor: TlsAcceptor::from(Arc::new(config)) })
    }
}

/// A new self-signed certificate and its key, both PEM. Its names and dates matter to nobody, since
/// clients go by the fingerprint.
fn make() -> Result<(String, String), rcgen::Error> {
    let key = rcgen::KeyPair::generate()?;
    let mut params = rcgen::CertificateParams::new(["localhost".to_string(), "127.0.0.1".to_string()])?;
    params.distinguished_name = rcgen::DistinguishedName::new();
    params.distinguished_name.push(rcgen::DnType::CommonName, "OpenBoard server");
    params.extended_key_usages = vec![rcgen::ExtendedKeyUsagePurpose::ServerAuth];
    let certificate = params.self_signed(&key)?;
    Ok((certificate.pem(), key.serialize_pem()))
}
