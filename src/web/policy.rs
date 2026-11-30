//! What a page may load. The one place that decides it: the engine asks it
//! for each page it makes and each navigation the app asks for (a typed
//! error), each navigation of a page itself (`request_navigation`), each
//! new window a page asks for (`host::opened`), and each fetch
//! (`load_web_resource`).
//!
//! Rule: a page and a mod load `http:`, `https:`, `data:` and `blob:`
//! addresses, exact `about:blank`, and `about:srcdoc` child documents
//! ([`loadable`]), and `file:` addresses only inside the folder the page
//! was made with ([`Folder`]). Every other scheme is refused, and only its
//! scheme is told: `javascript:` from a mod (a page's own `javascript:` never
//! reaches a fetch), `ftp:`, an application's custom scheme, and anything
//! else the OS could open.
//!
//! The fetch check is the one that keeps pages off the disk and off the
//! schemes the OS opens. Servo hands every fetch to the embedder's
//! `load_web_resource` before it dispatches the scheme (`intercept_request`
//! in `main_fetch`, `components/net/fetch/methods.rs`, Servo 1879c93b):
//! documents of any navigation, a meta refresh or a form included, images,
//! styles, scripts, fonts and workers, and WebSocket handshakes, which the
//! same list decides ([`fetchable`]). Redirects: Servo calls the hook again
//! for each hop, but hands it the first address of the chain, not the hop's
//! (`intercept_request` sends `request.url()`,
//! `components/net/request_interceptor.rs`, which is the first entry of the
//! URL list, `components/shared/net/request.rs`), so the hook cannot judge
//! a hop. Each hop is judged by Servo's own rule instead: a redirect to a
//! scheme other than `http:` or `https:` is a network error
//! (`http_redirect_fetch`, `components/net/http_loader.rs`), and this list
//! allows both. Servo's protocol handlers cannot
//! take over `http`, `https`, `about` or `file`
//! (`components/net/protocols/mod.rs`), so this is the lowest hook the
//! embedder has. Loads that Servo makes without a fetch stay outside:
//! `javascript:` URLs, which run script in the page, and `about:blank` and
//! `srcdoc` child documents, made from text the page already has. None of
//! them reads the network or a file; whatever they load in turn is a fetch
//! again, and meets this check.
//!
//! Limit: the fetch check sees the request, not the response
//! (`WebResourceRequest`, `components/shared/embedder/lib.rs`), so no rule
//! here reads a response's headers. Servo 1879c93b downloads nothing: it
//! has no download hook in `WebViewDelegate`, reads no
//! `Content-Disposition` of a navigation, shows a type it cannot render as
//! an inline "Unknown content type" page (`load_document`,
//! `components/script/dom/servoparser/mod.rs`), and leaves the `download`
//! attribute a TODO (`components/script/dom/html/textual/htmlanchorelement.rs`).
use super::Error;

mod folder;

pub use folder::Folder;

/// The longest `data:` address a page takes, in bytes: 1 MiB, the most text
/// the shell passes to one state method (`MAX_COMPONENT_DATA_STRING_BYTES`,
/// `vendor/gpui-kit/crates/shell/src/engine/quickjs/mod.rs`), so `WebPage`
/// and `navigate` take the same documents.
pub const MAX_DATA_ADDRESS: usize = 1024 * 1024;

/// The longest address of any other scheme a page takes, in bytes.
pub const MAX_ADDRESS: usize = 8 * 1024;

/// `address` as a URL a page with `folder` may load. Rule: an address from a mod is
/// measured before it is copied, parsed or kept; one over its bound is
/// refused whole ([`Error::LongAddress`]), never cut. The bound is
/// [`MAX_DATA_ADDRESS`] for an address that starts with `data:` (as the URL
/// parser reads it: leading spaces and controls skipped, any case), else
/// [`MAX_ADDRESS`]; a `data:` address written another way gets the smaller
/// bound. An address over [`MAX_DATA_ADDRESS`] is refused with that bound,
/// whatever its scheme, before its scheme is read.
pub(super) fn address(address: &str, folder: Option<&Folder>) -> Result<url::Url, Error> {
    measured(address)?;
    let url = url::Url::parse(address).map_err(|_| Error::Address)?;
    loadable(&url, folder)?;
    Ok(url)
}

/// The length check of [`address`] alone: nothing of `address` is copied.
pub(super) fn measured(address: &str) -> Result<(), Error> {
    // Rule (M6): over the largest bound, an address is refused by its
    // length alone, before any scan of it.
    if address.len() > MAX_DATA_ADDRESS {
        return Err(Error::LongAddress {
            len: address.len(),
            max: MAX_DATA_ADDRESS,
        });
    }
    let max = if starts_as_data(address) {
        MAX_DATA_ADDRESS
    } else {
        MAX_ADDRESS
    };
    if address.len() > max {
        return Err(Error::LongAddress {
            len: address.len(),
            max,
        });
    }
    Ok(())
}

fn starts_as_data(address: &str) -> bool {
    let start = address.trim_start_matches(|c: char| c <= ' ');
    start
        .get(..5)
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case("data:"))
}

/// Whether a page with `folder` may load `url` ([the module's rule](self)).
pub(super) fn loadable(url: &url::Url, folder: Option<&Folder>) -> Result<(), Error> {
    match url.scheme() {
        "http" | "https" | "data" | "blob" => Ok(()),
        "about" if matches!(url.as_str(), "about:blank" | "about:srcdoc") => Ok(()),
        "file" if folder.is_some_and(|folder| folder.holds(url)) => Ok(()),
        "file" => Err(Error::OutsideFolder),
        scheme => Err(Error::Refused {
            scheme: scheme.to_owned(),
        }),
    }
}

/// A fetch of a page with `folder` that the engine lets through:
/// [`loadable`] of the address Servo hands the hook. For a redirect hop
/// that is still the first address; the hop itself meets Servo's HTTP(S)
/// rule ([the module's rule](self)).
pub(super) fn fetchable(url: &url::Url, folder: Option<&Folder>) -> bool {
    loadable(url, folder).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn address_of(text: &str) -> Result<url::Url, Error> {
        address(text, None)
    }

    fn verdict(address: &str) -> Result<(), Error> {
        let url = url::Url::parse(address).map_err(|_| Error::Address)?;
        loadable(&url, None)
    }

    #[test]
    fn web_and_inline_addresses_load_and_every_other_scheme_is_refused() {
        for loaded in [
            "about:blank",
            "about:srcdoc",
            "data:text/html,<p>hi",
            "https://example.com/",
            "http://127.0.0.1:1/",
            "blob:https://example.com/0",
        ] {
            assert!(verdict(loaded).is_ok(), "{loaded}");
        }
        assert!(matches!(
            verdict("file:///etc/passwd"),
            Err(Error::OutsideFolder)
        ));
        for (refused, scheme) in [
            ("about:blank?x", "about"),
            ("about:blank#top", "about"),
            ("about:config", "about"),
            ("javascript:alert(1)", "javascript"),
            ("ftp://example.com/", "ftp"),
            ("mailto:a@example.com", "mailto"),
            ("vscode://file/etc/passwd", "vscode"),
            ("herdr-preview://localhost/", "herdr-preview"),
        ] {
            assert!(
                matches!(verdict(refused), Err(Error::Refused { scheme: told }) if told == scheme),
                "{refused}"
            );
        }
    }

    #[test]
    fn an_address_over_its_bound_is_refused_whole() {
        let data = |len: usize| {
            let head = "data:text/plain,";
            format!("{head}{}", "x".repeat(len - head.len()))
        };
        assert!(address_of(&data(MAX_DATA_ADDRESS)).is_ok());
        assert!(address_of(&format!(" DATA:{}", &data(MAX_DATA_ADDRESS - 1)[5..])).is_ok());
        assert!(matches!(
            address_of(&data(MAX_DATA_ADDRESS + 1)),
            Err(Error::LongAddress { len, max: MAX_DATA_ADDRESS }) if len == MAX_DATA_ADDRESS + 1
        ));
        // Another scheme gets the smaller bound, before the policy is asked.
        let https = |len: usize| format!("https://a/{}", "x".repeat(len - 10));
        assert!(address_of(&https(MAX_ADDRESS)).is_ok());
        assert!(matches!(
            address_of(&https(MAX_ADDRESS + 1)),
            Err(Error::LongAddress {
                max: MAX_ADDRESS,
                ..
            })
        ));
        // A data: address the prefix does not show gets the smaller bound.
        let hidden = format!("da\tta:,{}", "x".repeat(MAX_ADDRESS));
        assert!(matches!(
            address_of(&hidden),
            Err(Error::LongAddress {
                max: MAX_ADDRESS,
                ..
            })
        ));
    }
}
