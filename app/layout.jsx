import "./globals.css";

export const metadata = {
  title: "Walmart Profit Dashboard | Arrow Distribution",
  description: "Walmart sales and profit by client, live from the Walmart Marketplace API",
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
