# Razorpay setup

The customer app uses Razorpay's native checkout for Food and Goocart Store orders. The backend calculates the total, creates the Razorpay order, verifies the returned signature and captured payment, and only then creates the customer order and sends vendor/partner notifications. Store stock is held while checkout is open and returned automatically if the customer abandons checkout.

## Backend environment

Set these on the backend host (never in the mobile app, repository, or chat):

```env
RAZORPAY_KEY_ID=rzp_test_...
RAZORPAY_KEY_SECRET=...
```

Start with Test Mode keys and complete a real test checkout before changing to Live Mode keys. The app receives only the public Key ID from the backend. If the keys are missing, the backend rejects online checkout and leaves the order uncreated; Cash on Delivery continues to work.

After setting the keys, deploy the backend changes and restart the backend container so the new environment and routes are loaded. Rebuild the Customer Android app after installing the native Razorpay SDK. A JavaScript-only update cannot add the native checkout module to an already-installed APK.

## Current scope and operational notes

- Food checkout and Goocart Store checkout support Razorpay plus the existing COD option.
- Bike Taxi and Parcel continue to use their existing booking flow because those screens do not currently offer a payment-method selector.
- Successful checkout is finalized by the app's signed Razorpay callback and a server-side Payments API check. A Razorpay webhook for recovery when the app is force-closed during the callback is not included yet; reconcile late captured payments in the Razorpay dashboard until that is added.
- The app signing config must match the Firebase Android app registered for package `com.goocart.customers` to create a new Firebase-enabled Android build.
