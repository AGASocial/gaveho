import type { Metadata } from 'next'
import { LegalPage, Section, ContactEmail, ContactLink } from '@/components/legal/legal-page'

export const metadata: Metadata = {
  title: 'Privacy Policy',
  description: 'How gaveho.com and GAVEHO Social handle personal data.',
}

const ul = 'list-disc pl-6 space-y-1'

export default function PrivacyPage() {
  return (
    <LegalPage
      command="cat legal/privacy.md"
      title="Privacy Policy"
      intro="gaveho.com is the personal website of Gabriel Vega (AGA Social). It includes a blog, a public chat assistant on the blog, the Kit de Agentes digital product, and GAVEHO Social, a private admin tool used to publish the operator's own videos and images to the operator's own Instagram, TikTok and YouTube accounts. This policy describes what personal data is processed and why."
    >
      <Section title="Who we are">
        <p>gaveho.com and GAVEHO Social are operated by Gabriel Vega, who is responsible for the processing described here. Contact: <ContactEmail />.</p>
      </Section>

      <Section title="Data received from TikTok, Instagram and YouTube">
        <p>When an account is connected to GAVEHO Social through TikTok Login Kit or the Instagram API, we receive and store:</p>
        <ul className={ul}>
          <li>Basic profile information: account ID, username and display name.</li>
          <li>Access and refresh tokens, with their expiry and granted scopes. Tokens are encrypted at rest.</li>
        </ul>
        <p>When the operator connects a YouTube channel through Google OAuth, we receive the channel id and title and OAuth tokens (details in the Google / YouTube section).</p>
        <p>We do not receive or store passwords, direct messages or follower data.</p>
      </Section>

      <Section title="How this data is used">
        <p>Account data is used only to publish content that the account owner has chosen to publish, to check publishing status, and to keep the connection working (token refresh). It is not used for advertising or profiling, and it is not sold.</p>
      </Section>

      <Section title="Google / YouTube API Services">
        <p>GAVEHO Social uses YouTube API Services.</p>
        <p>
          Google user data accessed via OAuth scopes{' '}
          <code className="font-mono text-sm">https://www.googleapis.com/auth/youtube.upload</code> and{' '}
          <code className="font-mono text-sm">https://www.googleapis.com/auth/youtube.readonly</code>: the channel id and title (and channel thumbnail), OAuth access and refresh tokens (stored encrypted server-side), the ids of videos uploaded through GAVEHO Social and basic statistics (views, likes, comments).
        </p>
        <p>This data is used only to upload the operator&apos;s own videos to the operator&apos;s own YouTube channel and to show publishing status and basic stats.</p>
        <p>It is not sold, and it is not shared with anyone except Google, as needed to perform the uploads and read stats.</p>
        <p>It is not used for advertising and not used to train AI models.</p>
        <p>
          GAVEHO Social&apos;s use and transfer of information received from Google APIs adheres to the{' '}
          <a href="https://developers.google.com/terms/api-services-user-data-policy" className="text-emerald-600 dark:text-emerald-400 underline">
            Google API Services User Data Policy
          </a>
          , including the Limited Use requirements.
        </p>
        <p>
          Use of Google data is also described in the{' '}
          <a href="http://www.google.com/policies/privacy" className="text-emerald-600 dark:text-emerald-400 underline">
            Google Privacy Policy
          </a>
          .
        </p>
        <p>
          Revoking access: the operator can revoke access in Google Account security settings at{' '}
          <a href="https://security.google.com/settings/security/permissions" className="text-emerald-600 dark:text-emerald-400 underline">
            https://security.google.com/settings/security/permissions
          </a>
          , or disconnect the YouTube account in GAVEHO Social, which deletes the stored tokens and attempts to revoke them at Google.
        </p>
        <p>Data deletion on request via <ContactEmail />.</p>
        <p>Retention: tokens and channel data are kept while the channel is connected and deleted when the account is deleted or on a deletion request; records of uploaded videos (ids, status, stats) are kept with the post records until the posts or account are deleted.</p>
      </Section>

      <Section title="Uploaded content">
        <p>Videos, images and covers uploaded in GAVEHO Social are stored in a Supabase Storage bucket. Captions, schedules and publishing status are stored in a Supabase database. The storage bucket is publicly readable by URL, because Instagram and TikTok fetch media from a public URL when publishing. Anyone who has a file&apos;s URL can view it.</p>
        <ul className={ul}>
          <li>Images (including covers) are stored as re-encoded JPEGs under <code className="font-mono text-sm">posts/</code>, and videos uploaded in the admin under <code className="font-mono text-sm">reels/</code>. These files are <strong>not</strong> deleted automatically when a post or account is deleted. They stay in storage, still reachable by URL, until removed manually. They are removed on a deletion request.</li>
          <li>Files uploaded through the agent API go under <code className="font-mono text-sm">agent/&lt;account id&gt;/</code>. Files no post uses are deleted automatically after about 24 hours.</li>
        </ul>
      </Section>

      <Section title="Kit de Agentes (free template and digital product)">
        <p>On <code className="font-mono text-sm">/kit</code> you can request a free template or buy the Kit de Agentes con Grok Bot. When you do:</p>
        <ul className={ul}>
          <li>If you request the free template, we store your email address, the form source, and timestamps. We use that address to send the template and, occasionally, practical notes about agents. You can ask to be removed by writing to <ContactEmail />.</li>
          <li>If you buy the kit, Stripe processes the payment. We receive the checkout session id, your email, the amount, and the payment status so we can deliver access. We do not store your card number.</li>
          <li>Kit files live in a private Supabase Storage bucket. Access is delivered with short-lived signed links and by email.</li>
        </ul>
      </Section>

      <Section title="Blog chat assistant">
        <p>The blog has a public chat assistant that answers questions about the blog&apos;s content. When you use it:</p>
        <ul className={ul}>
          <li>Your message (up to 1,000 characters) is sent to AI model providers through Vercel AI Gateway to find relevant articles and generate an answer. We do not store chat messages in our database.</li>
          <li>Your IP address is used as a rate-limiting key and stored by Upstash (Redis). Rate-limit windows expire after about one hour, and Upstash rate-limit analytics may keep these records longer.</li>
        </ul>
        <p>Please do not enter personal or sensitive information in the chat.</p>
      </Section>

      <Section title="Service providers (processors)">
        <p>We use these providers to run the site, and they process data on our behalf:</p>
        <ul className={ul}>
          <li><strong>Vercel</strong>: hosting and request logs.</li>
          <li><strong>Supabase</strong>: database, authentication for the admin, and file storage.</li>
          <li><strong>Vercel AI Gateway</strong>, routing to <strong>Anthropic</strong> and <strong>OpenAI</strong>: generates captions from admin-uploaded images and caption context (account label, username, caption voice and notes), and processes blog chat messages.</li>
          <li><strong>Upstash</strong>: rate limiting for the blog chat and the kit forms, using visitors&apos; IP addresses.</li>
          <li><strong>Stripe</strong>: processes one-time payments for the Kit de Agentes. Stripe receives the payment details you enter on its checkout page.</li>
          <li><strong>Resend</strong>: sends the free template and the kit access email to the address you provide.</li>
          <li><strong>TikTok</strong>, <strong>Meta (Instagram)</strong> and <strong>Google (YouTube API Services)</strong>: receive the content you choose to publish, together with the account&apos;s access token.</li>
        </ul>
        <p>We do not sell personal data or share it with anyone else, except where required by law.</p>
      </Section>

      <Section title="Retention, deletion and disconnecting">
        <ul className={ul}>
          <li><strong>Deleting</strong> an account in GAVEHO Social removes its stored tokens and its posts from the database. For TikTok accounts it also attempts to revoke the access token with TikTok, refreshing it first if it has expired. For YouTube accounts it also attempts to revoke the tokens at Google. It then deletes the account&apos;s agent upload files that no remaining post references. Files still used by other accounts&apos; posts are kept until those posts are deleted. These steps are best-effort and never block the deletion.</li>
          <li>Images, covers and videos stored under <code className="font-mono text-sm">posts/</code> and <code className="font-mono text-sm">reels/</code> are not deleted when an account is deleted (see Uploaded content).</li>
          <li><strong>Deactivating</strong> an account stops publishing but keeps its tokens and posts until it is deleted.</li>
          <li>Content that has already been published on TikTok, Instagram or YouTube stays there. Remove it on those platforms.</li>
        </ul>
      </Section>

      <Section id="data-deletion" title="Data deletion instructions">
        <p>To stop access and have your data deleted:</p>
        <ol className="list-decimal pl-6 space-y-1">
          <li><strong>TikTok:</strong> open TikTok, go to Settings and privacy → Security and permissions → Apps and services, and remove GAVEHO Social.</li>
          <li><strong>Instagram:</strong> open Instagram, go to Settings → Apps and websites (or Accounts Center), and remove GAVEHO Social.</li>
          <li>
            <strong>YouTube:</strong> open{' '}
            <a href="https://security.google.com/settings/security/permissions" className="text-emerald-600 dark:text-emerald-400 underline">
              https://security.google.com/settings/security/permissions
            </a>{' '}
            and remove GAVEHO Social / access for the YouTube connection.
          </li>
          <li><strong>And/or by email:</strong> send a deletion request to <ContactEmail /> with the subject &quot;Data deletion&quot; and your TikTok, Instagram or YouTube username.</li>
        </ol>
        <p>Revoking access stops the tokens from working. On an email request, we will make reasonable efforts to delete the related data within 30 days and confirm by email.</p>
      </Section>

      <Section title="Cookies and local storage">
        <p>We do not use tracking or advertising cookies. We use only:</p>
        <ul className={ul}>
          <li>Supabase Auth session cookies, for signing in to the admin.</li>
          <li><code className="font-mono text-sm">gaveho_tiktok_oauth_state</code>, a short-lived cookie that protects the TikTok connection flow.</li>
          <li><code className="font-mono text-sm">gaveho_youtube_oauth_state</code>, a short-lived cookie that protects the YouTube connection flow.</li>
          <li>A <code className="font-mono text-sm">theme</code> value in your browser&apos;s localStorage that remembers light or dark mode.</li>
        </ul>
      </Section>

      <Section title="Children">
        <p>The site is not directed to children under 13, and we do not knowingly collect their personal data.</p>
      </Section>

      <Section title="Changes to this policy">
        <p>We may update this policy. Changes will be posted on this page with a new &quot;Last updated&quot; date.</p>
      </Section>

      <Section title="Contact">
        <p>Email: <ContactEmail />. You can also reach Gabriel Vega on <ContactLink />.</p>
      </Section>
    </LegalPage>
  )
}
