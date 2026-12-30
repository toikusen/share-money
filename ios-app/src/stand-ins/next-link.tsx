type Props = React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }

/** The app has the ledgers; every other page is on the website, which Capacitor opens in the browser. */
export default function Link({ href, ...rest }: Props) {
  return /^\/trips(\/[\w-]+)?$/.test(href) ? <a href={`#${href}`} {...rest} /> : <a href={__SITE__ + href} target="_blank" rel="noreferrer" {...rest} />
}
