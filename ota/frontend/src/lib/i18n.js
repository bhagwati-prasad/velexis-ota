// UI strings of the storefront (ota/frontend/README.md §7, conventions §4). The MVP is English only: every text a page
// shows lives here, so a translation can come later without touching pages. `t(key, params)` fills `{name}`
// placeholders and picks the plural form of an entry with `one` / `other` forms through `Intl.PluralRules` for the
// `count` parameter. Texts are always set with `textContent`, so parameters are never parsed as HTML.
//
// Money, dates and durations are formatted with `Intl` in lib/format.js (the OTA's `defaultLocale`); the plural rules
// and the numbers inside these strings follow the language of the strings themselves (English).

/** The language of the strings below (and of their plural rules). */
export const LANGUAGE = "en";

/** @typedef {{ one: string, other: string }} PluralEntry */
/** @typedef {string | PluralEntry} Entry */

/** @type {Readonly<Record<string, Entry>>} */
export const STRINGS = Object.freeze({
  // Generic texts.
  "app.loading": "Loading",
  "app.retry": "Try again",
  "app.submitting": "Please wait…",

  // Counts.
  "results.count": { one: "{count} flight", other: "{count} flights" },

  // Header, account menu and footer (src/components/header.js, footer.js, lib/session.js).
  "header.currency": "Currency",
  "header.currencyOption": "{code} ({symbol})",
  "header.currencyChanged": "Prices will be shown in {currency} from your next search",
  "account.signIn": "Sign in",
  "account.menu": "Account",
  "account.account": "My account",
  "account.greeting": "Hi, {name}",
  "account.signOut": "Sign out",
  "account.signingOut": "Signing out…",
  "account.signedOut": "You are signed out",
  "account.signOutFailed": "We could not sign you out. Please try again.",
  "footer.terms": "Terms and conditions",
  "footer.privacy": "Privacy policy",
  "footer.cookies": "Cookie policy",
  "footer.refunds": "Cancellation and refunds",
  "footer.imprint": "Legal notice",
  "footer.accessibility": "Accessibility",
  "footer.helpCenter": "Help centre",
  "footer.support": "Support:",
  "footer.supportHours": "({hours})",

  // Search form (src/components/search-form.js, location-combobox.js, passenger-picker.js).
  "location.none": "No airport or city found",
  "location.count": { one: "{count} airport or city found", other: "{count} airports or cities found" },
  "location.label": "{name} ({code})",
  "location.allAirports": "{city} (all airports)",
  "location.place": "{city}, {country}",
  "location.cityDetail": "{country} · {airports}",
  "passengers.adults": { one: "{count} adult", other: "{count} adults" },
  "passengers.children": { one: "{count} child", other: "{count} children" },
  "passengers.infants": { one: "{count} infant", other: "{count} infants" },
  "passengers.separator": ", ",
  "search.legTitle": "Flight {number}",
  "search.removeLeg": "Remove flight {number}",
  "search.legAdded": "Flight {number} added",
  "search.legRemoved": "Flight {number} removed",

  // Results page (src/pages/search.js, docs/pages.md §4).
  "results.title": "Flights from {from} to {to}",
  "results.titleMulti": "Multi-city flights",
  "results.titleNone": "Search flights",
  "results.place": "{name} ({code})",
  "results.route": "{from} → {to}",
  "results.dates": "{depart} – {return}",
  "results.leg": "{route} on {date}",
  "results.separator": " · ",
  "results.legSeparator": "; ",
  "results.searching": "Searching airlines…",
  "results.loading": "Loading flights…",
  "results.showing": "Showing {shown} of {total}",
  "results.loadMore": "Show more flights",
  "results.loadingMore": "Loading more flights…",
  "results.noOffers": "No flights found",
  "results.noOffersHint":
    "There are no flights for this search. Try nearby dates or airports, or change your search.",
  "results.noMatch": "No flights match these filters",
  "results.noMatchHint": "Remove some filters to see more flights.",
  "results.clearFilters": "Clear filters",
  "results.refresh": "Refresh results",
  "results.chooseSearch": "Choose where and when you want to fly, then search.",
  "results.earlier": "One day earlier: {dates}",
  "results.later": "One day later: {dates}",
  "results.fromCity": "From any airport in {place}",
  "results.toCity": "To any airport in {place}",

  // Offer cards and itineraries (src/components/offer-card.js, itinerary.js).
  "cabin.ECONOMY": "Economy",
  "cabin.PREMIUM_ECONOMY": "Premium economy",
  "cabin.BUSINESS": "Business",
  "cabin.FIRST": "First",
  "airline.label": "{name} ({code})",
  "itinerary.outbound": "Outbound",
  "itinerary.return": "Return",
  "itinerary.leg": "Flight {number}",
  "itinerary.direct": "Direct",
  "itinerary.stops": { one: "{count} stop via {airports}", other: "{count} stops via {airports}" },
  "itinerary.stopCount": { one: "{count} stop", other: "{count} stops" },
  "itinerary.dayOffset": { one: "+{count} day", other: "+{count} days" },
  "offer.label": "{airlines}, {price}",
  "offer.selectLabel": "Select this flight for {price}",
  "offer.totalFor": { one: "Total for {count} traveller", other: "Total for {count} travellers" },
  "offer.perAdult": "{price} per adult",
  "offer.checkedBags": { one: "{count} checked bag included", other: "{count} checked bags included" },
  "offer.noCheckedBag": "No checked bag included",
  "offer.refundable": "Refundable",
  "offer.nonRefundable": "Non-refundable",
  "offer.changeable": "Changes allowed",
  "offer.notChangeable": "No changes allowed",
  // The price page's total box and the checkout's payment step, before payment, when the fare's conditions say both
  // `refundable: false` and `changeable: false` (OFE-033).
  "fare.noChangesNoRefunds": "This fare cannot be changed or refunded.",
  "offer.seatsLeft": { one: "{count} seat left at this price", other: "{count} seats left at this price" },
  "offer.tag.cheapest": "Cheapest",
  "offer.tag.fastest": "Fastest",
  "offer.tag.best": "Best",
  "segment.flight": "{airline} · {flightNumber}",
  "segment.operatedBy": "Operated by {airline}",
  "segment.endpoint": "{time} {place}",
  "segment.terminal": "{place}, terminal {terminal}",
  "segment.layover": "{duration} connection in {place}",
  "segment.airportChange": "Change of airport: the next flight leaves from {place}",
  "segment.overnight": "Overnight connection",

  // Offer page (src/pages/offer.js, docs/pages.md §5) and its fare families (src/components/fare-families.js).
  "offerPage.title": "Flight from {from} to {to}",
  "offerPage.titleReturn": "Return flight from {from} to {to}",
  "offerPage.titleMulti": "Multi-city trip",
  "offerPage.boundDate": "{title} {date}",
  "offerPage.loading": "Loading flight details…",
  "offerPage.backToResults": "Back to results",
  "offerPage.searchAgain": "Search again for current prices",
  "offerPage.searchFlights": "Search flights",
  "offerPage.missing": "We could not find this flight",
  "traveller.ADULT": "Adult",
  "traveller.CHILD": "Child",
  "traveller.SENIOR": "Senior",
  "traveller.YOUNG": "Young traveller",
  "traveller.STUDENT": "Student",
  "traveller.HELD_INFANT": "Infant on a lap",
  "traveller.SEATED_INFANT": "Infant with a seat",
  "baggage.eachAdult": "Each adult",
  "baggage.checked": "Checked bags: {allowance}",
  "baggage.cabin": "Cabin bags: {allowance}",
  "baggage.unknown": "not known yet",
  "baggage.route": "{from}–{to}",
  "baggage.segment": "{route}: {allowance}",
  "baggage.segmentSeparator": "; ",
  "bags.pieces": { one: "{count} bag", other: "{count} bags" },
  "bags.piecesWeight": {
    one: "{count} bag of {weight} {unit}",
    other: "{count} bags of {weight} {unit} each",
  },
  "bags.weight": "{weight} {unit} in total",
  "bags.none": "None",
  "fares.fare": "Your fare",
  "fares.checkedBags": "Checked bags",
  "fares.cabinBag": "Cabin bag",
  "fares.refund": "Refund",
  "fares.change": "Change",
  "fares.featureLabel": "{label}:",
  "fares.status.included": "Included",
  "fares.status.chargeable": "For a fee",
  "fares.status.not_offered": "Not included",
  "fares.status.unknown": "Not known",
  "fares.total": "{price} in total",
  "fares.base": "Your fare from the results",
  "fares.more": "{amount} more than your fare",
  "fares.less": "{amount} less than your fare",
  "fares.samePrice": "Same price as your fare",
  "fares.loading": "Looking for other fares on these flights…",
  "fares.choose": "Compare what each fare includes and choose one.",
  "fares.found": { one: "{count} fare to choose from", other: "{count} fares to choose from" },
  "fares.selected": "Selected fare: {name}, {price} in total",
  "fares.pricing": "Confirming the price with the airline…",

  // Price page (src/pages/price.js, docs/pages.md §6) and its breakdown (src/components/price-breakdown.js).
  "pricePage.loading": "Loading your price…",
  "pricePage.loaded": "Your price: {price} in total",
  "pricePage.missing": "We could not find this price",
  "pricePage.priceAgain": "Price this flight again",
  "pricePage.reprice": "Re-price this flight",
  "pricePage.fare": "Fare: {name}",
  "pricePage.heldFor": "Price held for {time}",
  "pricePage.expiringSoon": {
    one: "Less than {count} minute left at this price",
    other: "Less than {count} minutes left at this price",
  },
  "pricePage.expired": "Price expired",
  "pricePage.changed": "The airline changed the price from {old} to {new}",
  "pricePage.more": "{amount} more than expected",
  "pricePage.less": "{amount} less than expected",
  "pricePage.continue": "Continue to checkout",
  "pricePage.continueNewPrice": "Continue at the new price, {price}",
  "pricePage.opening": "Opening the checkout…",
  "pricePage.verifyEmail": "Verify your e-mail address to book",
  "pricePage.resend": "Send the link again",
  "pricePage.resent": "If your e-mail address still needs verifying, we have sent you a new link.",
  "pricePage.resendFailed": "We could not send the link right now. Please try again in a moment.",
  "breakdown.travellersTitle": "Price per traveller",
  "breakdown.detailsTitle": "What the total includes",
  "breakdown.travellers.ADULT": { one: "{count} adult", other: "{count} adults" },
  "breakdown.travellers.CHILD": { one: "{count} child", other: "{count} children" },
  "breakdown.travellers.SENIOR": { one: "{count} senior", other: "{count} seniors" },
  "breakdown.travellers.YOUNG": { one: "{count} young traveller", other: "{count} young travellers" },
  "breakdown.travellers.STUDENT": { one: "{count} student", other: "{count} students" },
  "breakdown.travellers.HELD_INFANT": { one: "{count} infant on a lap", other: "{count} infants on a lap" },
  "breakdown.travellers.SEATED_INFANT": {
    one: "{count} infant with a seat",
    other: "{count} infants with a seat",
  },
  "breakdown.travellers.other": { one: "{count} traveller", other: "{count} travellers" },
  "breakdown.traveller": "{type} {number}",
  "breakdown.each": "{price} each",
  "breakdown.fare": "Fare {price}",
  "breakdown.taxes": "Taxes and charges {price}",
  "breakdown.fees": "Fees {price}",
  "breakdown.base": "Fares",
  "breakdown.taxesLine": "Taxes and charges",
  "breakdown.feesLine": "Fees",
  "breakdown.extras": "Extras",
  "breakdown.total": "Total",
  // PriceBreakdownFee.type: the label of a fee line without its own (Amadeus fees; service fees carry fee_rules labels).
  "fee.ticketing": "Ticketing fee",
  "fee.form_of_payment": "Payment fee",
  "fee.supplier": "Airline fee",
  "fee.service_fee": "Service fee",
  "fee.other": "Fee",
  // PriceBreakdownService.type: extras already in the total.
  "service.CHECKED_BAGS": "Extra checked bags",
  "service.CABIN_BAGS": "Extra cabin bags",
  "service.SEATS": "Seats",
  "service.MEALS": "Meals",
  "service.OTHER_SERVICES": "Other services",
  // Extras the checkout sells (AncillaryCatalogue), shown without a selection.
  "extras.checkedBags": "Extra checked bags",
  "extras.cabinBags": "Extra cabin bags",
  "extras.service.PRIORITY_BOARDING": "Priority boarding",
  "extras.service.AIRPORT_CHECKIN": "Airport check-in",
  "extras.service.FAST_TRACK": "Fast track at security",
  "extras.seats": "A preferred seat, by seat number",
  "extras.from": "from {price}",
  // What the airline needs at booking (PricingBookingRequirements).
  "requirements.names": "The full name of each traveller, as in their passport or ID card",
  "requirements.email": "An e-mail address",
  "requirements.mobilePhone": "A mobile phone number",
  "requirements.phone": "A phone number",
  "requirements.dateOfBirth": "The date of birth of each traveller",
  "requirements.gender": "The gender of each traveller",
  "requirements.document": "Passport or ID card details",
  "requirements.documentCity": "The city where each passport or ID card was issued",
  "requirements.residence": "The address of residence of each traveller",
  "requirements.redress": "A redress number, if a traveller has one",
  "requirements.spanishResident": "Spanish resident discount details",
  "requirements.airFranceDiscount": "Air France discount card details",
  "requirements.postalCode": "A postal code",
  "requirements.invoiceAddress": "An invoice address",
  "requirements.mailingAddress": "A postal address",
  // Fare rules (FareRuleSet) in the "Changes and refunds" disclosure.
  "rules.refund": "Refund",
  "rules.change": "Change",
  "rules.label": "{label}:",
  "rules.notAllowed": "Not allowed",
  "rules.allowed": "Allowed",
  "rules.free": "Allowed free of charge",
  "rules.forFee": "Allowed for a fee",
  "rules.feeUpTo": "Allowed for a fee of up to {price} per traveller",
  "rules.categoryFeeUpTo": "Allowed for a fee of up to {price}",
  "rules.unknown": "Not known",
  "rules.failed": "The fare rules could not be loaded right now",
  "rules.availableSoon": "The fare rules will be available in about a minute",
  "rules.availableInMinutes": {
    one: "The fare rules will be available in about {count} minute",
    other: "The fare rules will be available in about {count} minutes",
  },
  "rules.category.REFUND": "Refund",
  "rules.category.EXCHANGE": "Change",
  "rules.category.REVALIDATION": "Revalidation",
  "rules.category.REISSUE": "Reissue",
  "rules.category.REBOOK": "Rebooking",
  "rules.category.CANCELLATION": "Cancellation",
  "rules.noteTitle": "{name} ({fareBasis})",

  // Checkout page (src/pages/checkout.js, docs/pages.md §7) and its components (stepper, traveller-form,
  // contact-form, ancillary-picker, error-summary).
  "checkout.title": "{step} – Checkout",
  "checkout.loading": "Loading your checkout…",
  "checkout.loaded": "Checkout: {step}",
  "checkout.missing": "We could not find this checkout",
  "checkout.step.travellers": "Travellers",
  "checkout.step.contacts": "Contact details",
  "checkout.step.extras": "Extras",
  "checkout.step.payment": "Payment",
  "checkout.stepLabel": "{number}. {name}",
  "checkout.stepStatus.done": "(done)",
  "checkout.stepStatus.current": "(current step)",
  "checkout.stepStatus.locked": "(not yet)",
  "checkout.heldUntil": "We hold this price until {time}.",
  "checkout.travellerTitle": "Traveller {number}: {type}",
  "checkout.travellerTitleNamed": "Traveller {number}: {name}, {type}",
  "checkout.travellerNumber": "Traveller {number}",
  "checkout.infantWith": "Travels on the lap of traveller {number}.",
  "checkout.chooseCountry": "Choose a country",
  "checkout.countryCodeHint": "The two-letter country code, for example GB",
  "checkout.documentStored":
    "We have the number {number}. Leave the field empty to keep it, or enter the number again to change it.",
  "checkout.travellersSaved": "Travellers saved",
  "checkout.travellersIncomplete": "Travellers saved. Some details are still missing",
  "checkout.contactsSaved": "Contact details saved",
  "checkout.extrasFailed": "Extras cannot be added right now",
  "checkout.extrasGroup": "{kind}: {flights}",
  "checkout.extrasServices": "Services",
  "checkout.extrasSeats": "Seats",
  "checkout.extrasNone": "No extra bag",
  "checkout.extrasPriceLater": "Price confirmed by the airline",
  "checkout.extrasNewTotal": "With these extras the airline's total is {new} (before: {old}).",
  "checkout.extrasNewTotalOnly": "With these extras the airline's total is {new}.",
  "checkout.extrasConfirm": "Confirm the new total, {price}",
  "checkout.extrasSaved": "Extras saved. Your total is {price}",
  "checkout.extraRemoved": "{label} is no longer available and was removed. Check your extras and continue.",
  "checkout.extraUnavailable": "One of the extras is no longer available. Check your extras and continue.",
  "checkout.remarkLabel": "Request {number} (optional)",
  "checkout.method.card": "Card",
  "checkout.method.airline_card": "Card, charged by the airline",
  "checkout.cardBrands": "Accepted: {brands}",
  "checkout.cardFeeNote": "A card fee may be added on the next page, depending on your card.",
  "checkout.airlineCardTotal": "The airline charges your card at its own price, shown on the next page.",
  "checkout.terms": "terms and conditions",
  "checkout.privacy": "privacy policy",
  "checkout.fareRules": "fare rules",
  "checkout.readBefore": "Please read the ",
  "checkout.listSeparator": ", the ",
  "checkout.listLast": " and the ",
  "checkout.newTab": " (each opens in a new tab).",
  "checkout.conditions": "This fare: {conditions}.",
  "checkout.paymentPreparing": "Preparing the payment…",
  "checkout.paymentsUnavailable": "Payments are not available yet",
  "checkout.airlineCardUnavailable": "Paying the airline by card is not available. You can pay by card.",
  "checkout.paymentNewTotal":
    "The new total is {new} (before: {old}). Check it, then continue to the payment.",
  "checkout.paymentProviderError":
    "The payment service is not answering. Nothing was charged. Please try again.",
  "checkout.incomplete": "Some details are still missing",
  "checkout.notSaved": "This could not be saved. Check the details and try again.",
  "checkout.reapplied":
    "This checkout was changed in another tab. We saved your changes on top of the latest version.",
  "checkout.stale": "This checkout was changed in another tab again. Reload to see the latest version.",
  "checkout.reload": "Reload",
  // Authentication pages (src/pages/account-*.js, docs/pages-account.md §5) and lib/session.js.
  "auth.signedIn": "You are signed in",
  "auth.invalidCredentials": "The e-mail address or the password is not right",
  "auth.remainingAttempts": {
    one: "{count} more attempt before sign-in is paused for 15 minutes.",
    other: "{count} more attempts before sign-in is paused for 15 minutes.",
  },
  "auth.locked": "Too many attempts: sign-in is paused for 15 minutes",
  "auth.lockedUntil": "You can try again after {time}, or reset your password now.",
  "auth.lockedHint": "Try again in 15 minutes, or reset your password now.",
  "auth.emailNotVerified": "Confirm your e-mail address first",
  "auth.emailNotVerifiedHint": "We have sent you a new link. Open it, then sign in again.",
  "auth.resend": "Send the link again",
  "auth.resent": "If your e-mail address still needs confirming, we have sent you a new link.",
  "auth.resendFailed": "We could not send the link right now. Please try again in a moment.",
  "auth.resetPassword": "Reset your password",
  "auth.alreadyRegistered": "An account with this e-mail address already exists",
  "auth.alreadyRegisteredHint": "Sign in, or reset your password if you have forgotten it.",
  "auth.signIn": "Sign in",
  "auth.checkEmail": "We have sent a link to {email}. Open it to confirm your e-mail address, then sign in.",
  "auth.rule.minLength": {
    one: "Use at least {count} character.",
    other: "Use at least {count} characters.",
  },
  "auth.rule.uppercase": "Include an upper-case letter.",
  "auth.rule.lowercase": "Include a lower-case letter.",
  "auth.rule.digit": "Include a digit.",
  "auth.rule.symbol": "Include a symbol, such as ! or #.",
  "auth.rule.breached": "Common passwords and passwords found in data breaches are refused.",
  "auth.verifying": "Confirming your e-mail address…",
  "auth.verified": "{email} is confirmed",
  "auth.emailChanged": "From now on, sign in with {email}.",
  "auth.claimed": {
    one: "{count} earlier booking made with this address now appears in My bookings.",
    other: "{count} earlier bookings made with this address now appear in My bookings.",
  },
  "auth.continueAccount": "Go to my account",
  "auth.continueSignIn": "Sign in",
  "auth.verifyToken.expired": "This link has expired",
  "auth.verifyToken.used": "This link has already been used",
  "auth.verifyToken.unknown": "This link does not work",
  "auth.verifyTokenHint.used": "Your e-mail address may already be confirmed: try to sign in.",
  "auth.verifyTokenHint": "We can send you a new link to confirm your e-mail address.",
  "auth.verifyNoToken": "Open the link in the e-mail we sent you",
  "auth.verifyNoTokenHint": "If the link does not work any more, we can send you a new one.",
  "auth.verifyTaken": "This e-mail address now belongs to another account",
  "auth.verifyTakenHint": "Your account keeps its current e-mail address.",
  "auth.resetToken": "This link has expired or has already been used",
  "auth.resetTokenHint": "Request a new link: it works for 60 minutes.",
  "auth.resetNoToken": "Open the link in the e-mail we sent you",
  "auth.resetNoTokenHint": "If you have not received one, request a new link.",
  "auth.requestNewLink": "Request a new link",
  // Account page (src/pages/account-index.js, docs/pages-account.md §6).
  "accountPage.loading": "Loading your account…",
  "accountPage.verified": "(confirmed)",
  "accountPage.notVerified": "(not confirmed yet)",
  "accountPage.verifyTitle": "Confirm your e-mail address",
  "accountPage.verifyText": "We sent a link to {email}. Open it to confirm your address.",
  "accountPage.pendingTitle": "Confirm your new e-mail address",
  "accountPage.pendingText": "We sent a link to {pending}. Until you open it, you sign in with {email}.",
  "accountPage.saved": "Your profile is saved",
  "accountPage.noChanges": "There is nothing new to save",
  "accountPage.stale": "Your profile was updated elsewhere",
  "accountPage.staleHint": "Reload to see the latest version. What you typed stays in the form.",
  "accountPage.reload": "Reload",
  "accountPage.reloaded":
    "We loaded the latest version of your profile and kept what you typed. Check it, then save again.",
  "accountPage.emailRequested": "We sent a link to {email}. Open it to finish the change.",
  "accountPage.emailKept": "You keep signing in with {email}.",
  "accountPage.passwordChanged": "Your password is changed",
  "accountPage.passwordChangedOthers": "You are signed out on your other devices.",
  "accountPage.tooManyPasswords": "Too many wrong passwords",
  "accountPage.tryAgainIn": {
    one: "Try again in {count} minute, or reset your password.",
    other: "Try again in {count} minutes, or reset your password.",
  },
  "accountPage.tryAgainLater": "Try again later, or reset your password.",
  "accountPage.linkJustSent": "We sent a link a moment ago",
  "accountPage.linkJustSentHint": "Wait a minute before asking for another one.",
  "accountPage.sessionEnded": "Your session has ended",
  "accountPage.sessionEndedHint": "Sign in again to continue. What you typed stays on this page.",
  "accountPage.signOutAll": "Sign out everywhere",
  "accountPage.signedOutEverywhere": "You are signed out on every device",
  "accountPage.deleteBlocked": "Your account cannot be deleted yet",
  "accountPage.deleteBlockedHint":
    "Some of your bookings are still waiting for payment, tickets or a refund. Try again once they are settled, or contact us.",
  "accountPage.blockedBooking": "View booking {number}",
  "accountPage.deleted": "Your account is deleted",
  "accountPage.exportNote":
    "If you would like a copy of your data, write to {email} before you delete your account.",
  // The checks and API rules of the authentication forms.
  "field.taken": "An account with this e-mail address already exists",
  "field.outdated": "The terms have just changed: reload the page to read them, then accept them",
  "field.TERMS_NOT_ACCEPTED": "Accept the terms and conditions and the privacy policy to create an account",
  "field.too_weak": "Choose a stronger password",
  "field.PASSWORD_TOO_WEAK": "Choose a stronger password",
  "field.PASSWORD_TOO_SHORT": "This password is too short",
  "field.PASSWORD_TOO_LONG": "This password is too long",
  "field.PASSWORD_BREACHED":
    "This password is too common or has appeared in a data breach. Choose another one.",
  "field.PASSWORD_SAME_AS_CURRENT": "Choose a password different from your current one",
  // The checks and API rules of the account page (account.update, auth.changePassword, account.delete).
  "field.incorrect": "This is not your current password",
  "field.CURRENT_PASSWORD_INCORRECT": "This is not your current password",
  "field.blank": "Fill in this field",
  "field.in_future": "The date of birth cannot be in the future",
  "field.SAME_EMAIL": "This is already the address you sign in with",
  // Card payment page (src/pages/checkout-pay-card.js, docs/pages.md §8).
  "payCard.title": "Pay by card – Checkout",
  "payCard.loading": "Loading your payment…",
  "payCard.ready": "Enter your card, then review the total",
  "payCard.missing": "We could not find this payment",
  "payCard.backToPayment": "Back to the payment step",
  "payCard.unavailable": "Card payment is unavailable",
  "payCard.airlineCard": "Pay with the airline card instead",
  "payCard.reviewing": "Checking the card fee…",
  "payCard.reviewed": "Your final total is {price}",
  "payCard.checkCard": "Check your card details",
  "payCard.noCardFee": "No card fee",
  "payCard.brandNotAccepted": "We cannot take this card. Pay with one of these cards: {brands}.",
  "payCard.brandNotAcceptedNone": "We cannot take this card. Please pay with another card.",
  "payCard.pay": "Pay {price}",
  "payCard.paying": "Confirming your payment. Do not close this page.",
  "payCard.paid": "Payment confirmed. Completing your booking…",
  "payCard.cardFailed": "The payment did not go through. Check your card or use another card.",
  "payCard.restarting": "Starting the payment again…",
  "payCard.restarted": "We started the payment again. Review the total once more, then pay.",
  "payCard.restartFailed": "We could not start the payment again",
  "payCard.newTotal": "The new total is {new} (before: {old}). Review it, then pay.",
  "payCard.newTotalOnly": "The new total is {new}. Review it, then pay.",
  "payCard.providerError": "The payment service is not answering. Nothing was charged. Please try again.",
  "payCard.updateFailed": "The card form could not show the new total. Please try again.",
  // Complete page (src/pages/checkout-complete.js, docs/pages.md §10).
  "complete.checkingPayment": "Checking your payment…",
  "complete.waitingForBank": "Waiting for your bank to confirm the payment…",
  "complete.booking": "Booking your flight with the airline. Do not close this page.",
  "complete.booked": "Your booking is confirmed. Opening your confirmation…",
  "complete.confirming": "We are confirming your booking with the airline",
  "complete.missing": "We could not find this payment",
  "complete.notConfirmed": "Your bank has not confirmed the payment yet",
  "complete.paymentFailed": "Payment did not go through",
  "complete.backToCard": "Back to the card payment",
  "complete.newTotal": "The new total is {new} (before: {old}).",
  "complete.newTotalOnly": "The new total is {new}.",
  "complete.notBooked": "Your booking did not go through",
  "complete.checkDetails": "Check your details",
  "complete.amountMismatch": "Your payment no longer matches the total",
  "complete.stillRunning": "Your booking is still being completed",
  // Confirmation page (src/pages/confirmation.js, docs/pages.md §11).
  "confirmation.title": "Your booking",
  "confirmation.loading": "Loading your booking…",
  "confirmation.ticketed": "Your tickets are issued",
  // A booking complete without e-tickets, and one whose confirmation is held back (OBE-186).
  "confirmation.ticketless": "Your booking is confirmed",
  "confirmation.finalising": "We are finalising your booking",
  "confirmation.confirmed": "Booking confirmed",
  "confirmation.pending": "We are confirming your booking with the airline",
  "confirmation.failed": "Your booking did not go through",
  "confirmation.cancelled": "This booking is cancelled",
  // A confirmed booking whose ticketing failed, and one whose tickets wait for the staff (OFE-033): the API's
  // ticketing line (`ticketing.message`) is shown, and these texts only when the API gives none.
  "confirmation.problem": "There is a problem with your tickets",
  "confirmation.review": "Booking confirmed",
  "confirmation.ticketedText": "Your e-tickets are ready.",
  "confirmation.ticketedEmail": "Your e-tickets are ready. We have sent them to {email}.",
  "confirmation.ticketlessText":
    "The airline issues no e-ticket for this booking: you check in with the airline's booking reference.",
  "confirmation.ticketlessEmail":
    "The airline issues no e-ticket for this booking: you check in with the airline's booking reference. We have sent the details to {email}.",
  "confirmation.finalisingText": "We will e-mail you as soon as your booking is confirmed.",
  "confirmation.finalisingEmail": "We will e-mail {email} as soon as your booking is confirmed.",
  "confirmation.confirmedText": "Your tickets are being issued. We will e-mail you when they are ready.",
  "confirmation.confirmedEmail":
    "Your tickets are being issued. We will e-mail them to {email} when they are ready.",
  "confirmation.pendingText":
    "This can take a few minutes. Please do not book again: this page updates by itself, and we will e-mail you.",
  "confirmation.pendingEmail":
    "This can take a few minutes. Please do not book again: this page updates by itself, and we will e-mail {email}.",
  "confirmation.stillPending":
    "We are still confirming your booking. We will e-mail you as soon as it is decided, or check again now.",
  "confirmation.failedText": "You have not been charged.",
  "confirmation.problemText": "Your e-tickets are not issued yet. Our team is working on your booking.",
  "confirmation.reviewText": "Our team is looking after your booking. We will e-mail you.",
  "confirmation.reviewEmail": "Our team is looking after your booking. We will e-mail {email}.",
  "confirmation.cancelledText": "The details of the cancellation are on your booking page.",
  "confirmation.ticket": "{number}: {name}",
  "confirmation.traveller": "{firstName} {lastName}",
  "confirmation.airlineReference": "{originSystemCode} {reference}",
  "confirmation.airlineReferences": "Airline reference for online check-in: {references}",
  "confirmation.missing": "We could not find this booking",
  "confirmation.findBooking": "Find your booking",
  "confirmation.lookup": "Find your booking with its reference",
  // My bookings (src/pages/bookings.js, docs/pages-account.md §2).
  "bookings.pageTitle": "{tab} trips – My bookings",
  "bookings.tab.upcoming": "Upcoming",
  "bookings.tab.past": "Past",
  "bookings.tab.cancelled": "Cancelled",
  "bookings.loading": "Loading your bookings…",
  "bookings.loaded": { one: "{count} booking shown", other: "{count} bookings shown" },
  "bookings.loadedMore": { one: "{count} more booking shown", other: "{count} more bookings shown" },
  "bookings.loadMore": "Load more",
  "bookings.loadingMore": "Loading more bookings…",
  "bookings.empty.upcoming": "No upcoming trips",
  "bookings.empty.past": "No past trips",
  "bookings.empty.cancelled": "No cancelled trips",
  "bookings.route": "{from} → {to}",
  "bookings.place": "{name} ({code})",
  "bookings.dates": "{depart} – {return}",
  "bookings.travellers": {
    one: "{count} traveller: {name}",
    other: "{count} travellers: {name} and others",
  },
  "bookings.scheduleChanged": "The airline changed the flight times",
  "bookings.ticketsPending": "Tickets are being issued",
  // A card whose ticketing failed (OFE-033): the API's line once the booking is read, else this; then the support.
  "bookings.ticketingProblem": "There is a problem with your tickets.",
  "bookings.problemNotice": "{message} {support}",
  "bookings.support": "Please contact us at {email}.",
  "bookings.supportNone": "Please contact us.",
  // The status of a booking (My bookings and the booking page): a word as well as a colour.
  "bookingStatus.pending": "Being confirmed",
  "bookingStatus.confirmed": "Confirmed",
  "bookingStatus.ticketed": "Ticketed",
  // The booking page's words for a ticketless booking and a held-back confirmation (OBE-186).
  "bookingStatus.ticketless": "Confirmed, no e-ticket",
  "bookingStatus.finalising": "Being finalised",
  "bookingStatus.partially_ticketed": "Partly ticketed",
  "bookingStatus.cancelled": "Cancelled",
  "bookingStatus.failed": "Not completed",
  "bookingStatus.cancellation_requested": "Cancellation requested",
  // Booking page (src/pages/booking.js, docs/pages-account.md §3).
  "booking.title": "Booking {reference}",
  "booking.titleNone": "Your booking",
  "booking.loading": "Loading your booking…",
  "booking.missing": "Booking not found",
  "booking.findBooking": "Find your booking",
  "booking.lookup": "Find your booking with its reference",
  "booking.myBookings": "My bookings",
  "booking.bookedAt": "Booked on {time}",
  "booking.syncedAt": "Last checked with the airline on {time}.",
  "booking.notSynced": "Not checked with the airline yet.",
  "booking.refreshing": "Checking your booking with the airline…",
  "booking.refreshed": "Your booking is up to date with the airline",
  "booking.refreshFailed":
    "The airline is not answering right now. These are the details we saved last; try again in a minute.",
  "booking.ticketing": "Tickets are being issued; we will e-mail you",
  "booking.finalising": "We are finalising your booking. We will e-mail you as soon as it is confirmed.",
  "booking.ticketless":
    "The airline issues no e-ticket for this booking: you check in with the airline's booking reference.",
  "booking.noTicket": "No e-ticket: check in with the airline's booking reference",
  "booking.pendingBooking":
    "We are confirming your booking with the airline. This page updates by itself, and we will e-mail you.",
  "booking.failedBooking": "This booking did not go through. You have not been charged.",
  // A confirmed booking whose ticketing failed, and one whose tickets wait for the staff (OFE-033): the API's
  // ticketing line (`ticketing.message`) is shown, and these texts only when the API gives none.
  "booking.ticketingProblem": "Your e-tickets are not issued yet. Our team is working on your booking.",
  "booking.ticketingReview": "Our team is looking after your booking. We will e-mail you.",
  // The support contact under a ticketing problem (the confirmation page and the booking page, OFE-033).
  "ticketingProblem.support": "If you have questions, please contact us at {email}.",
  "ticketingProblem.supportNone": "If you have questions, please contact us.",
  "booking.traveller": "{name}, {type}",
  "booking.tickets": { one: "E-ticket {numbers}", other: "E-tickets {numbers}" },
  "booking.segmentStatus.WAITLISTED": "Waitlisted",
  "booking.segmentStatus.CANCELLED": "Cancelled",
  "booking.segmentStatus.PENDING": "Waiting for the airline",
  "booking.segmentStatus.DENIED": "Refused by the airline",
  "booking.segmentStatus.flown": "Flown",
  "booking.segmentChanged": "New times",
  "booking.contactNone": "No contact details",
  "booking.phone": "+{code} {number}",
  "booking.contactsSaved": "Your contact details are updated",
  "booking.contactsSavedEmail": "Your contact details are updated. We have sent a confirmation to {email}.",
  "booking.contactsStale":
    "This booking changed meanwhile. We loaded the latest version: check your changes and save again.",
  "booking.contactsTimeout":
    "The airline has not confirmed the change yet. The contact details on this page are what we know now; check again in a few minutes.",
  "booking.notModifiable": "This booking can no longer be changed online",
  "booking.documentsNotTicketed": "Your documents appear here once your tickets are issued.",
  "booking.documentsPending": "Your documents are being prepared. Please check again in a few minutes.",
  "booking.documentsNone": "There are no documents for this booking yet.",
  "booking.documentsFailed": "Your documents could not be loaded right now",
  "booking.documentDownload": "Download {name}",
  "booking.documentDetail": "{fileName}, {time}",
  "booking.documentPreparing": "Being prepared",
  "booking.documentNotReady": "The document is being prepared, try again in a minute",
  "booking.documentGone":
    "This document is no longer available. Reload the page to see the current documents.",
  "booking.downloading": "Preparing your download…",
  "booking.cancelledTitle": "This booking is cancelled",
  "booking.cancelledOn": "Cancelled on {time}.",
  "booking.cancellationRequestedTitle": "Cancellation requested",
  "booking.cancellationRequested":
    "We received your cancellation request on {time}. We will e-mail you when it is done.",
  "booking.estimatedRefund": "Estimated refund: {amount}.",
  // Why a live booking cannot be cancelled now: one sentence for every value of `allowedActions.reasons` (OFE-033).
  "booking.cancelReason.cancelled": "This booking is cancelled.",
  "booking.cancelReason.failed": "This booking did not go through.",
  "booking.cancelReason.pending":
    "Something about this booking is still being processed. You can cancel it online once that is done.",
  "booking.cancelReason.flown": "Part of the trip has already been flown.",
  "booking.cancelReason.too_close_to_departure": "The first flight leaves in less than 3 hours.",
  "booking.cancelReason.disabled_by_ota": "Online cancellation is not offered for this booking.",
  "booking.cancelReason.ticketed_non_refundable": "Your tickets are issued and the fare cannot be refunded.",
  "booking.cancelReason.not_ticketed": "You can cancel this booking online once your tickets are issued.",
  "booking.cancelReason.throttled": "Please try again in a minute.",
  "booking.cancelReason.not_offered_by_airline":
    "The airline does not offer online cancellation for this booking.",
  "booking.cancelReason.not_supported": "This booking cannot be cancelled online.",
  "document.kind.e_ticket_receipt": "E-ticket receipt",
  "document.kind.emd_receipt": "Receipt for extras",
  "document.kind.itinerary": "Itinerary",
  "document.kind.invoice": "Invoice",
  "document.kind.credit_note": "Credit note",
  // Cancellation.refundStatus: what happens to the money of a cancelled booking.
  "refundStatus.authorization_voided": "The amount reserved on your card is released.",
  "refundStatus.pending": "Your refund of {amount} is on its way.",
  "refundStatus.pendingNoAmount": "Your refund is on its way.",
  "refundStatus.processing": "Your refund of {amount} is on its way.",
  "refundStatus.processingNoAmount": "Your refund is on its way.",
  "refundStatus.succeeded": "{amount} has been refunded to you.",
  "refundStatus.succeededNoAmount": "Your refund is done.",
  "refundStatus.failed": "There is a problem with your refund. Our team is on it and will contact you.",
  "refundStatus.manual_review": "Our team is checking your refund and will contact you.",
  // The booking's timeline (src/components/booking-timeline.js).
  "timeline.more": "Show earlier events",
  "timeline.loadingMore": "Loading earlier events…",
  "timeline.failed": "The history of this booking could not be loaded right now",
  // The cancellation dialog (src/components/cancel-dialog.js, docs/pages-account.md §3).
  "cancel.quoting": "Checking your refund…",
  "cancel.mode.release": "Your tickets are not issued yet.",
  "cancel.mode.void": "Your tickets can still be voided until {time}.",
  "cancel.mode.refund": "Your tickets are refunded under the fare rules.",
  "cancel.mode.request_only": "We will send your request to the airline; refunds follow the fare rules",
  // Before a request-only cancellation is sent (OFE-033).
  "cancel.requestOnlyNote":
    "Our travel agency handles this cancellation with the airline. Sending the request does not cancel or refund anything yet: we will e-mail you when it is done.",
  "cancel.refund": "If you cancel now, you get back {refund} of the {paid} you paid.",
  "cancel.refundNone": "If you cancel now, nothing is refunded.",
  "cancel.penalty": "Airline penalty: {amount}",
  "cancel.otaFee": "Fees we keep: {amount}",
  "cancel.line": "{name}: {refund} back",
  "cancel.validUntil": "This estimate is valid until {time}.",
  "cancel.notAllowed": "This booking can no longer be cancelled online",
  "cancel.notAllowed.flown": "Part of the trip has already been flown.",
  "cancel.notAllowed.too_close_to_departure": "The first flight leaves in less than 3 hours.",
  "cancel.notAllowed.disabled_by_ota": "Online cancellation is not offered for this booking.",
  "cancel.notAllowed.pending": "A cancellation of this booking is already being processed.",
  "cancel.confirmRefund": "Cancel and get {refund} back",
  "cancel.confirm": "Cancel the booking",
  "cancel.request": "Send the cancellation request",
  "cancel.done": "Your booking is cancelled",
  "cancel.requestSent": "Request sent",
  "cancel.requestSentText": "We have sent your cancellation request. We will e-mail you when it is done.",
  "cancel.refundChanged": "The refund changed from {old} to {new}. Check the new amount, then confirm again.",
  "cancel.stale": "This booking changed meanwhile. Check the refund again, then confirm.",
  "cancel.timeout": "The airline has not confirmed the cancellation yet",
  "cancel.timeoutText":
    "We are checking it and will e-mail you. You do not need to do anything, and please do not cancel again.",
  // Guest lookup (src/pages/lookup.js, docs/pages-account.md §4). One message for every mismatch: it never says which
  // of the reference and the name was wrong.
  "lookup.found": "Booking found, opening it…",
  "lookup.notFound": "We could not find a booking with these details",
  "lookup.notFoundHint":
    "Check the booking reference in your confirmation e-mail and the last name of a traveller, then try again.",
  "lookup.tooManyAttempts": "Too many attempts, try again later",
  "lookup.tooManyAttemptsSeconds": {
    one: "Too many attempts, try again in {count} second",
    other: "Too many attempts, try again in {count} seconds",
  },
  "lookup.tooManyAttemptsMinutes": {
    one: "Too many attempts, try again in {count} minute",
    other: "Too many attempts, try again in {count} minutes",
  },
  "lookup.tooManyAttemptsHint":
    "To keep bookings safe, a booking can be looked up only a few times in a row.",
  "lookup.canTryAgain": "You can try again now",
  // AmadeusDocumentType: the documents a traveller can show.
  "document.PASSPORT": "Passport",
  "document.IDENTITY_CARD": "ID card",
  "document.VISA": "Visa",
  "document.KNOWN_TRAVELER": "Known traveller number",
  "document.REDRESS": "Redress number",

  // Filters (src/components/filters.js): labels of the facet values.
  "stops.0": "Direct",
  "stops.1": "1 stop",
  "stops.2": "2 or more stops",
  "band.early_morning": "Early morning",
  "band.morning": "Morning",
  "band.afternoon": "Afternoon",
  "band.evening": "Evening",
  "filters.window": "{band} {from}–{to}",
  "filters.windowFor": "{itinerary}: {band} {from}–{to}",
  "filters.from": "from {price}",
  "filters.count": "({count})",
  "filters.anyBags": "Any",
  "filters.minBags": { one: "At least {count} checked bag", other: "At least {count} checked bags" },
  "filters.refundable": "Refundable",
  "filters.changeable": "Changes allowed",
  "filters.maxPrice": "Up to {price}",
  "filters.maxDuration": "Up to {duration}",

  // Durations (lib/format.js): "7 h 35 min".
  "duration.hours": "{hours} h",
  "duration.minutes": "{minutes} min",
  "duration.hoursMinutes": "{hours} h {minutes} min",

  // Forms (lib/forms.js): the error summary and the messages of `fieldErrors[].code` (Ajv keywords and the codes
  // of the API's own checks). A message never repeats the rejected value: it may be a card number or a password.
  "form.errorSummary.title": { one: "There is {count} problem", other: "There are {count} problems" },
  "field.invalid": "Check this field",
  "field.required": "Fill in this field",
  "field.type": "Enter a valid value",
  "field.format": "Enter a value in the right format",
  "field.pattern": "Enter a value in the right format",
  "field.enum": "Choose one of the options",
  "field.const": "Choose one of the options",
  "field.minLength": "This is too short",
  "field.maxLength": "This is too long",
  "field.minimum": "This number is too small",
  "field.maximum": "This number is too large",
  "field.exclusiveMinimum": "This number is too small",
  "field.exclusiveMaximum": "This number is too large",
  "field.minItems": "Add more entries",
  "field.maxItems": "Remove some entries",
  "field.additionalProperties": "This field is not allowed",
  "field.luhn": "Check the card number",
  "field.expired": "The card has expired",
  // `card_data`: a cancellation comment, a special request or another free text that holds a card number
  // (FIX-W68-CARDTEXT, lead decision (37c)); the API refuses it before anything is stored or sent.
  "field.card_data": "Remove the card number: card details never go in this field",
  // TravelerFieldErrorCode: business rules of TRAVELER_DATA_INVALID, CONTACT_DATA_INVALID and CHECKOUT_INCOMPLETE.
  "field.REQUIRED": "Fill in this field",
  "field.INVALID_FORMAT": "Enter a value in the right format",
  "field.INVALID_CHARACTERS": "Use only Latin letters, spaces, hyphens and apostrophes",
  "field.NAME_TOO_LONG": "This name is too long for the airline",
  "field.AGE_MISMATCH_TRAVELER_TYPE": "The date of birth does not match this passenger type",
  "field.INFANT_OLDER_THAN_ADULT": "An infant must be younger than the adult travelling with them",
  "field.UNKNOWN_TRAVELER_ID": "This passenger is not part of the booking",
  "field.DUPLICATE_TRAVELER": "This passenger is entered twice",
  "field.SAVED_TRAVELER_NOT_FOUND": "This saved passenger no longer exists",
  "field.DOCUMENT_EXPIRED": "This document has expired",
  "field.DOCUMENT_EXPIRES_BEFORE_RETURN": "This document expires before the last flight",
  "field.DOCUMENT_TYPE_NOT_ACCEPTED": "The airline does not accept this type of document",
  "field.DISCOUNT_DATA_REQUIRED": "The airline needs the discount details",
  "field.EMAIL_INVALID": "Enter a valid e-mail address",
  "field.PHONE_INVALID": "Enter a valid phone number",
  "field.MOBILE_PHONE_REQUIRED": "Enter a mobile phone number",
  "field.COUNTRY_CALLING_CODE_REQUIRED": "Choose the country calling code",
  "field.PRIMARY_CONTACT_REQUIRED": "Add a contact for this booking",
  "field.INVOICE_ADDRESS_REQUIRED": "Add an invoice address",
  "field.POSTAL_CODE_REQUIRED": "Enter the postal code",
  "field.TOO_MANY_CONTACTS": "Remove a contact",
  "field.REJECTED_BY_AIRLINE": "The airline did not accept this value",
  // Checks of the search form before it leaves the page (src/components/search-form.js, docs/pages.md §3).
  "field.LOCATION_REQUIRED": "Enter an airport or city",
  "field.LOCATION_NOT_CHOSEN": "Choose an airport or city from the list, or type its 3-letter code",
  "field.SAME_LOCATION": "Choose a destination different from the departure",
  "field.DATE_REQUIRED": "Choose a date",
  "field.DATE_IN_PAST": "Choose today or a later date",
  "field.RETURN_BEFORE_DEPARTURE": "The return cannot be before the departure",
  "field.LEG_BEFORE_PREVIOUS": "This flight cannot be before the flight above it",
  "field.ADULTS_RANGE": "Choose between 1 and 9 adults",
  "field.CHILDREN_RANGE": "Choose between 0 and 8 children",
  "field.INFANTS_RANGE": "Choose between 0 and 9 infants",
  "field.TOO_MANY_SEATS": "At most 9 passengers can have a seat (adults and children together)",
  "field.INFANTS_EXCEED_ADULTS": "Each infant travels on an adult's lap: add an adult or remove an infant",
  // The payment step's own check (src/pages/checkout.js, docs/pages.md §7).
  "field.TERMS_REQUIRED":
    "Accept the terms and conditions, the privacy policy and the fare rules to continue",
  // The lookup page's own check (src/pages/lookup.js, docs/pages-account.md §4).
  "field.BOOKING_REFERENCE_FORMAT":
    "Enter the reference as in your confirmation e-mail: 5 to 10 letters and digits",

  // Page states (lib/errors.js, ota/frontend/docs/pages.md §2 and the pages' state tables).
  "state.suspended": "This travel site is temporarily unavailable",
  "state.unknown-host": "This storefront does not exist",
  "state.unavailable": "The service is not available right now. Nothing is lost: try again in a moment.",
  "state.rate-limited": "Busy, try again in a few seconds",
  "state.supplier-not-configured": "Flight search is not available yet",
  "state.supplier-unavailable": "Airlines are not answering right now",
  "state.supplier-timeout": "Airlines are not answering right now",
  "state.supplier-error": "The airline could not complete this request",
  "state.search-expired": "Prices have expired",
  "state.offer-expired": "This fare is no longer available",
  "state.checkout-expired": "Your session expired",
  "state.expired": "This page has expired",
  "state.price-changed": "The airline changed the price",
  "state.sold-out": "This flight just sold out",
  "state.stale": "This was updated in another tab. Reload to see the latest version.",
  "state.conflict": "This could not be done in its current state",
  "state.payment-failed": "The payment did not go through",
  "state.not-found": "We could not find what you are looking for",
  "state.signed-out": "Sign in to continue",
  "state.email-not-verified": "Verify your e-mail address to continue",
  "state.feature-disabled": "This is not available on this site",
  "state.forbidden": "You cannot do this",
  "state.validation": "Check the highlighted fields",
  "state.aborted": "Cancelled",
  "state.unexpected": "Something went wrong. Please try again.",
  // A second line under some state titles (src/boot.js renderState).
  "stateHint.suspended": "Please come back later.",
  "stateHint.unknown-host":
    "Check the address in your browser. If you followed a link, it may be out of date.",
  "stateHint.supplier-not-configured": "This travel site is still being set up. Please come back later.",
  "stateHint.search-expired": "Prices change quickly. Refresh to search again with the same details.",
  "stateHint.offer-expired": "Fares are held for a short time only. Search again to see the current prices.",
  "stateHint.price-expired":
    "The airline holds a confirmed price for a short time only. Re-price to see the current price.",
  "stateHint.sold-out": "Choose another flight from the results.",
  "stateHint.checkout-expired":
    "Prices are held for a short time only. Price the flight again to see the current price.",
  "stateHint.email-not-verified": "Open the link in the e-mail we sent you, then try again.",
  "stateHint.card-unavailable": "Nothing was charged. Please try again in a moment.",
  "stateHint.payment-not-confirmed":
    "Nothing is booked yet. Try again in a moment, or go back to the card payment.",
  "stateHint.complete-payment-failed":
    "Nothing was booked and your card was not charged. Try again with the same card or another one.",
  "stateHint.complete-price-changed": "Your card has not been charged. Check the new total, then pay again.",
  "stateHint.complete-sold-out": "Nothing was booked and you have not been charged. Choose another flight.",
  "stateHint.complete-expired": "The amount reserved on your card is released. Search again to book.",
  "stateHint.complete-offer-expired":
    "Your card has not been charged. Fares are held for a short time only: search again to see the current prices.",
  "stateHint.complete-not-booked": "The airline could not confirm it. You have not been charged.",
  "stateHint.complete-incomplete": "Your card has not been charged. Check your details, then pay again.",
  "stateHint.complete-amount-mismatch": "Nothing was charged. Start the payment again from the payment step.",
  "stateHint.complete-still-running":
    "Try again in a moment to see the outcome. Your flight will not be booked twice.",
  "stateHint.complete-confirming":
    "This can take a few minutes. Please do not pay again: try again in a moment to see the outcome.",
  "stateHint.confirmation-lookup":
    "Open this page in the browser you booked with, or find your booking with its reference and the last name of a traveller.",
  "stateHint.booking-lookup":
    "Open this page in the browser you booked with, or find your booking with its reference and the last name of a traveller.",
  "stateHint.cancel-unavailable": "If you need to cancel it, please contact us.",
});

const plurals = new Intl.PluralRules(LANGUAGE);
const numbers = new Intl.NumberFormat(LANGUAGE);

/**
 * Whether a string with this key exists.
 * @param {string} key
 */
export const hasString = (key) => Object.hasOwn(STRINGS, key);

/**
 * A parameter as text: numbers with the grouping of the strings' language, everything else with `String`.
 * @param {unknown} value
 */
const asText = (value) =>
  typeof value === "number" && Number.isFinite(value) ? numbers.format(value) : String(value);

/**
 * The UI string `key` with its `{name}` placeholders filled from `params`. An entry with plural forms is chosen by
 * `params.count` (`Intl.PluralRules`). An unknown key comes back as the key itself, so a missing string shows up in
 * review instead of an empty element; a placeholder without a parameter stays as it is.
 * @param {string} key
 * @param {Record<string, unknown>} [params]
 * @returns {string}
 */
export function t(key, params = {}) {
  if (!hasString(key)) {
    return key;
  }
  return templateOf(key, params).replace(/\{(\w+)\}/g, (placeholder, /** @type {string} */ name) =>
    Object.hasOwn(params, name) ? asText(params[name]) : placeholder,
  );
}

/**
 * Whether a parameter is a DOM node (of any document: a page may run in another window than the module).
 * @param {unknown} value
 * @returns {value is Node}
 */
const isNode = (value) =>
  typeof value === "object" &&
  value !== null &&
  typeof (/** @type {{ nodeType?: unknown }} */ (value).nodeType) === "number";

/**
 * The template of an existing key: its text, or the plural form `params.count` picks.
 * @param {string} key
 * @param {Record<string, unknown>} params
 */
function templateOf(key, params) {
  const entry = /** @type {Entry} */ (STRINGS[key]);
  return typeof entry === "string"
    ? entry
    : plurals.select(Number(params["count"])) === "one"
      ? entry.one
      : entry.other;
}

/**
 * The UI string `key` as parts to append to an element (`element.replaceChildren(...tParts(key, params))`): like `t`,
 * but a parameter that is a DOM node (a link) is put in its place as that node, never as text or HTML (OFE-033: the
 * support address as a `mailto:` link inside a sentence). Every other parameter is text, as with `t`.
 * @param {string} key
 * @param {Record<string, unknown>} [params]
 * @returns {Array<string | Node>}
 */
export function tParts(key, params = {}) {
  if (!hasString(key)) {
    return [key];
  }
  /** @type {Array<string | Node>} */
  const parts = [];
  const template = templateOf(key, params);
  let from = 0;
  for (const match of template.matchAll(/\{(\w+)\}/g)) {
    const name = /** @type {string} */ (match[1]);
    if (!Object.hasOwn(params, name)) {
      continue;
    }
    const value = params[name];
    parts.push(template.slice(from, match.index));
    parts.push(isNode(value) ? value : asText(value));
    from = match.index + match[0].length;
  }
  parts.push(template.slice(from));
  return parts.filter((part) => part !== "");
}

/**
 * The message of one API field error, from its `code` (never from the rejected value). Codes without a string of their
 * own get the generic "Check this field"; the API's English `message` is written for developers and is not shown.
 * @param {{ code?: unknown }} fieldError
 * @returns {string}
 */
export function fieldErrorMessage(fieldError) {
  const key = `field.${String(fieldError.code)}`;
  return hasString(key) ? t(key) : t("field.invalid");
}
