use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

pub fn token_digest(token: &[u8]) -> [u8; 32] {
    Sha256::digest(token).into()
}

pub fn is_authorized(header: &str, expected_digest: &[u8; 32]) -> bool {
    let Some(token) = header.strip_prefix("Bearer ") else {
        return false;
    };
    if token.is_empty() || token.chars().any(char::is_whitespace) {
        return false;
    }
    let presented = token_digest(token.as_bytes());
    expected_digest.ct_eq(&presented).into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_exactly_one_valid_bearer_token() {
        let digest = token_digest(b"secret-token");
        assert!(is_authorized("Bearer secret-token", &digest));
        assert!(!is_authorized("secret-token", &digest));
        assert!(!is_authorized("Bearer  secret-token", &digest));
        assert!(!is_authorized("Bearer secret-token ", &digest));
        assert!(!is_authorized("bearer secret-token", &digest));
        assert!(!is_authorized("Bearer wrong-token", &digest));
        assert!(!is_authorized("Bearer ", &digest));
    }

    #[test]
    fn digest_is_stable_and_fixed_length() {
        let first = token_digest(b"secret-token");
        let second = token_digest(b"secret-token");
        let other = token_digest(b"secret-token-2");
        assert_eq!(first, second);
        assert_ne!(first, other);
        assert_eq!(first.len(), 32);
    }
}
