//! Category serde coverage: every known category round-trips, unknown categories
//! deserialize to `Other` (so new categories never break old clients), and `Other`
//! still serializes to `"Other"` even though it accepts unknown tags on the way in.

use hashwick_protocol::ListingCategory;

#[test]
fn every_known_category_round_trips() {
    let categories = [
        ListingCategory::Music,
        ListingCategory::BooksAndZines,
        ListingCategory::Software,
        ListingCategory::Datasets,
        ListingCategory::AudioAndSamples,
        ListingCategory::Video,
        ListingCategory::Other,
    ];

    for category in categories {
        let json = serde_json::to_string(&category).expect("serialize category");
        let decoded: ListingCategory = serde_json::from_str(&json).expect("deserialize category");
        assert_eq!(decoded, category, "round-trip failed for {json}");
    }
}

#[test]
fn known_category_strings_are_stable() {
    let expected = [
        (ListingCategory::Music, "Music"),
        (ListingCategory::BooksAndZines, "Books & Zines"),
        (ListingCategory::Software, "Software"),
        (ListingCategory::Datasets, "Datasets"),
        (ListingCategory::AudioAndSamples, "Audio & Samples"),
        (ListingCategory::Video, "Video"),
        (ListingCategory::Other, "Other"),
    ];

    for (category, label) in expected {
        assert_eq!(
            serde_json::to_string(&category).expect("serialize category"),
            format!("\"{label}\"")
        );
        let decoded: ListingCategory = serde_json::from_str(&format!("\"{label}\""))
            .expect("deserialize category label");
        assert_eq!(decoded, category);
    }
}

#[test]
fn unknown_category_deserializes_to_other() {
    let decoded: ListingCategory =
        serde_json::from_str("\"Courses\"").expect("unknown category should not fail");
    assert_eq!(decoded, ListingCategory::Other);
}

#[test]
fn other_serializes_as_other() {
    assert_eq!(
        serde_json::to_string(&ListingCategory::Other).expect("serialize Other"),
        "\"Other\""
    );
}
